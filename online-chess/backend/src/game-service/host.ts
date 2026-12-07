/**
 * Holds the games this instance writes. Acquires a game's lease on demand (a
 * routed command) or when the game is orphaned (the sweep), renews every lease on
 * a timer, and drops a game the moment its lease is lost or a write is fenced.
 * @module game-service/host
 */
import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { Redis } from 'ioredis'
import type { BotStyle } from '../game/bot-policy.js'
import type { EngineState } from '../game/engine.js'
import { replay } from '../game/rules.js'
import type { Command, CommandResult, GameEvent } from '../game/types.js'
import { config } from '../shared/config.js'
import { pool } from '../shared/db.js'
import { logger } from '../shared/logger.js'
import { gamesOwned, leaseEvents } from '../shared/metrics.js'
import { channels } from '../shared/redis.js'
import { instanceOf, type LeaseStore } from './lease.js'
import { heartbeat, lastRenewal, liveInstances, preferredInstance, type InstanceInfo } from './registry.js'
import { claimGame, persistChange, type Claim } from './repo.js'
import { GameWriter } from './writer.js'

interface Owned {
  writer: GameWriter
  holder: string
  releaseTimer?: NodeJS.Timeout
}

export class GameHost {
  private readonly owned = new Map<string, Owned>()
  private readonly acquiring = new Map<string, Promise<GameWriter | CommandResult>>()
  private readonly orphanSeen = new Map<string, number>()
  private loops: NodeJS.Timeout[] = []

  constructor(
    readonly self: InstanceInfo,
    private readonly redis: Redis,
    private readonly pub: Redis,
    private readonly leases: LeaseStore,
  ) {}

  ownedGames(): GameWriter[] {
    return [...this.owned.values()].map((o) => o.writer)
  }

  async command(gameId: string, cmd: Command): Promise<CommandResult> {
    const writer = await this.writerFor(gameId)
    if (!(writer instanceof GameWriter)) return writer
    return writer.submit(cmd)
  }

  /** The loaded writer, or a fresh acquisition. Concurrent callers share one attempt. */
  async writerFor(gameId: string): Promise<GameWriter | CommandResult> {
    const existing = this.owned.get(gameId)
    if (existing && !existing.writer.isStopped()) return existing.writer
    let pending = this.acquiring.get(gameId)
    if (!pending) {
      pending = this.acquire(gameId).finally(() => this.acquiring.delete(gameId))
      this.acquiring.set(gameId, pending)
    }
    return pending
  }

  private async acquire(gameId: string): Promise<GameWriter | CommandResult> {
    const holder = `${this.self.id}|${randomBytes(6).toString('hex')}`
    if (!(await this.leases.acquire(gameId, holder, config.lease.ttlMs))) {
      return { status: 'lease_busy', owner: instanceOf(await this.leases.holder(gameId)) ?? undefined }
    }
    let claim: Claim | null
    try {
      claim = await claimGame(gameId, this.self.id, (inst) => lastRenewal(this.redis, inst))
    } catch (err) {
      logger.error({ err, gameId }, 'claim failed')
      await this.leases.release(gameId, holder).catch(() => undefined)
      return { status: 'error', reason: 'claim_failed' }
    }
    if (!claim) {
      await this.leases.release(gameId, holder).catch(() => undefined)
      return { status: 'not_found' }
    }
    const writer = await this.buildWriter(claim)
    this.owned.set(gameId, { writer, holder })
    gamesOwned.set(this.owned.size)
    if (claim.reason) {
      leaseEvents.inc({ event: claim.reason })
      logger.info({ gameId, reason: claim.reason, token: claim.token, previous: claim.previousInstance, outageCreditMs: claim.outageCreditMs }, 'claimed game')
      this.publish({
        type: 'event',
        gameId,
        version: claim.row.version,
        kind: 'writer',
        serverTs: Date.now(),
        fen: writer.chess.fen(),
        ply: claim.row.ply,
        drawOffer: claim.row.draw_offer,
        clock: writer.view().clock,
        writer: this.self.id,
        outageCreditMs: claim.outageCreditMs,
      })
    }
    writer.armTimers()
    if (writer.state.status !== 'active') this.scheduleRelease(gameId)
    return writer
  }

  private async buildWriter(claim: Claim): Promise<GameWriter> {
    const { row, moves } = claim
    const chess = replay(row.initial_fen, moves.map((m) => m.uci))
    const state: EngineState = {
      gameId: row.id,
      whiteId: row.white_id,
      blackId: row.black_id,
      ply: row.ply,
      version: row.version,
      status: row.status,
      result: row.result,
      endReason: row.end_reason,
      whiteMs: row.white_ms,
      blackMs: row.black_ms,
      // The claim checkpointed the clock at clockAtMs; translate that into monotonic time.
      turnStartMono: performance.now() - Math.max(0, Date.now() - claim.clockAtMs),
      incrementMs: row.increment_ms,
      drawOffer: row.draw_offer,
      abortDeadlineWall: row.ply < 2 && row.abort_deadline ? row.abort_deadline.getTime() : null,
      abortWindowMs: row.abort_ms,
      appliedMoveIds: new Map(moves.map((m) => [m.client_move_id, { ply: m.ply, userId: m.by_user_id }])),
    }
    const bots = new Map<string, BotStyle>()
    const r = await pool.query<{ id: string; username: string }>('SELECT id, username FROM users WHERE is_bot AND id = ANY($1::text[])', [
      [row.white_id, row.black_id],
    ])
    for (const b of r.rows) bots.set(b.id, b.username.startsWith('greedy') ? 'greedy' : 'random')
    const gameId = row.id
    const token = claim.token
    return new GameWriter(
      {
        instanceId: this.self.id,
        lagCapMs: config.clock.lagCapMs,
        botThinkMs: row.bot_think_ms ?? config.bots.thinkMs,
        bots,
        persist: (prevVersion, change) => persistChange(gameId, token, prevVersion, change),
        publish: (e) => this.publish(e),
        onEnded: () => this.scheduleRelease(gameId),
        onFenced: () => this.drop(gameId, 'fenced'),
      },
      state,
      chess,
    )
  }

  private publish(event: GameEvent): void {
    this.pub.publish(channels.game(event.gameId), JSON.stringify(event)).catch((err) => {
      // Clients detect the gap from the version numbers and resync from PostgreSQL.
      logger.warn({ err: err.message, gameId: event.gameId }, 'publish failed')
    })
  }

  private scheduleRelease(gameId: string): void {
    const o = this.owned.get(gameId)
    if (!o || o.releaseTimer) return
    o.releaseTimer = setTimeout(() => void this.release(gameId), config.lease.lingerMs)
  }

  async release(gameId: string): Promise<void> {
    const o = this.owned.get(gameId)
    if (!o) return
    this.drop(gameId, 'release')
    await this.leases.release(gameId, o.holder).catch(() => undefined)
  }

  private drop(gameId: string, event: 'lost' | 'fenced' | 'release'): void {
    const o = this.owned.get(gameId)
    if (!o) return
    o.writer.stop()
    if (o.releaseTimer) clearTimeout(o.releaseTimer)
    this.owned.delete(gameId)
    gamesOwned.set(this.owned.size)
    leaseEvents.inc({ event })
  }

  /** Heartbeat, then renew every lease in one round trip. A lease we no longer hold is dropped at once. */
  async renewAll(): Promise<void> {
    await heartbeat(this.redis, this.self, config.lease.ttlMs)
    const entries = [...this.owned.entries()].map(([gameId, o]) => ({ gameId, holder: o.holder }))
    const results = await this.leases.renewMany(entries, config.lease.ttlMs)
    results.forEach((ok, i) => {
      if (!ok) {
        logger.warn({ gameId: entries[i].gameId }, 'lease lost; dropping game')
        this.drop(entries[i].gameId, 'lost')
      }
    })
  }

  /**
   * Active games with no lease get a writer. The preferred instance (rendezvous
   * hash over live instances) claims at once; any instance claims an orphan that
   * has stayed unclaimed for two more sweeps, in case the preferred one is wedged.
   */
  async sweepOrphans(): Promise<void> {
    const r = await pool.query<{ id: string }>(`SELECT id FROM games WHERE status = 'active' ORDER BY created_at LIMIT 2000`)
    const candidates = r.rows.map((x) => x.id).filter((id) => !this.owned.has(id))
    if (candidates.length === 0) return
    const holders = await this.leases.holders(candidates)
    const live = (await liveInstances(this.redis)).map((i) => i.id)
    if (!live.includes(this.self.id)) live.push(this.self.id)
    const now = Date.now()
    const seen = new Set<string>()
    for (let i = 0; i < candidates.length; i++) {
      const gameId = candidates[i]
      if (holders[i]) continue
      seen.add(gameId)
      const first = this.orphanSeen.get(gameId) ?? now
      this.orphanSeen.set(gameId, first)
      const preferred = preferredInstance(live, gameId) === this.self.id
      if (preferred || now - first > 2 * config.lease.sweepMs + 200) void this.writerFor(gameId)
    }
    for (const id of this.orphanSeen.keys()) if (!seen.has(id)) this.orphanSeen.delete(id)
  }

  start(extra: { every: number; run: () => Promise<unknown>; name: string }[] = []): void {
    const loop = (name: string, every: number, run: () => Promise<unknown>) => {
      let busy = false
      this.loops.push(
        setInterval(() => {
          if (busy) return
          busy = true
          run()
            .catch((err) => logger.warn({ err: err?.message ?? err, loop: name }, 'loop iteration failed'))
            .finally(() => (busy = false))
        }, every),
      )
    }
    loop('renew', config.lease.renewMs, () => this.renewAll())
    loop('sweep', config.lease.sweepMs, () => this.sweepOrphans())
    for (const e of extra) loop(e.name, e.every, e.run)
  }

  /** Graceful shutdown: hand every game back so a peer can take it without waiting for expiry. */
  async shutdown(): Promise<void> {
    for (const t of this.loops) clearInterval(t)
    await Promise.all([...this.owned.keys()].map((id) => this.release(id)))
  }
}
