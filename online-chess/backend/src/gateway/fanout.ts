/**
 * Valkey pub/sub fan-out on a gateway. One subscription per game with local
 * sockets, shared by all of them. Players get events immediately; spectators get
 * moves and the result after the game's broadcast delay, timed from the writer's
 * commit timestamp. Events that arrive while a socket's snapshot is being read
 * are buffered and replayed after it, skipping anything the snapshot already had.
 * @module gateway/fanout
 */
import type { Redis } from 'ioredis'
import { config } from '../shared/config.js'
import { channels, keys } from '../shared/redis.js'
import { logger } from '../shared/logger.js'
import type { GameEvent } from '../game/types.js'
import type { MoveDTO } from './snapshot.js'

export interface GameEntry {
  role: 'play' | 'watch'
  ready: boolean
  buffer: GameEvent[]
  delayMs: number
  /** Players: the snapshot version. Spectators: the highest ply scheduled for delivery. */
  version: number
  maxPly: number
  endScheduled: boolean
  timers: Set<NodeJS.Timeout>
}

export interface ClientConn {
  id: string
  user: { id: string; username: string }
  games: Map<string, GameEntry>
  send(msg: unknown): void
}

/** What a spectator receives, after the delay. */
export interface SpectateMessage {
  type: 'spectate'
  gameId: string
  ply: number
  fen: string
  move?: MoveDTO
  end?: GameEvent['end']
  clock: GameEvent['clock']
}

export function spectateFromEvent(ev: GameEvent): SpectateMessage {
  const m = ev.move
  return {
    type: 'spectate',
    gameId: ev.gameId,
    ply: ev.ply,
    fen: ev.fen,
    clock: ev.clock,
    end: ev.end,
    move: m
      ? { ply: m.ply, uci: m.uci, san: m.san, fen: m.fen, color: m.color, moveId: m.moveId, thinkMs: m.thinkMs, lagCreditMs: m.lagCreditMs, chargedMs: m.chargedMs, whiteMs: m.whiteMs, blackMs: m.blackMs, serverTs: new Date(ev.serverTs).toISOString() }
      : undefined,
  }
}

export class Fanout {
  private readonly members = new Map<string, Set<ClientConn>>()
  private readonly reported = new Set<string>()
  private countTimer?: NodeJS.Timeout

  constructor(
    private readonly sub: Redis,
    private readonly redis: Redis,
    private readonly gatewayName: string,
  ) {
    sub.on('message', (channel: string, message: string) => this.onMessage(channel, message))
    // ioredis resubscribes after a reconnect, but messages published meanwhile are gone: tell clients to resync.
    let connectedOnce = false
    sub.on('ready', () => {
      if (connectedOnce) this.broadcastAll({ type: 'resync', reason: 'fanout_reconnected' })
      connectedOnce = true
    })
  }

  gamesWithMembers(): string[] {
    return [...this.members.keys()]
  }

  async add(client: ClientConn, gameId: string): Promise<void> {
    let set = this.members.get(gameId)
    if (!set) {
      set = new Set()
      this.members.set(gameId, set)
      await this.sub.subscribe(channels.game(gameId))
    }
    set.add(client)
  }

  remove(client: ClientConn, gameId: string): void {
    const entry = client.games.get(gameId)
    if (entry) for (const t of entry.timers) clearTimeout(t)
    client.games.delete(gameId)
    const set = this.members.get(gameId)
    if (!set) return
    set.delete(client)
    if (set.size === 0) {
      this.members.delete(gameId)
      this.sub.unsubscribe(channels.game(gameId)).catch(() => undefined)
    }
  }

  removeClient(client: ClientConn): void {
    for (const gameId of [...client.games.keys()]) this.remove(client, gameId)
  }

  private onMessage(channel: string, message: string): void {
    let ev: GameEvent
    try {
      ev = JSON.parse(message) as GameEvent
    } catch {
      return
    }
    if (channel !== channels.game(ev.gameId)) return
    for (const client of this.members.get(ev.gameId) ?? []) {
      const entry = client.games.get(ev.gameId)
      if (!entry) continue
      if (!entry.ready) entry.buffer.push(ev)
      else this.deliver(client, ev.gameId, entry, ev)
    }
  }

  deliver(client: ClientConn, _gameId: string, entry: GameEntry, ev: GameEvent): void {
    if (entry.role === 'play') {
      if (ev.version <= entry.version) return
      entry.version = ev.version
      client.send(ev)
      return
    }
    // Spectators: moves and the end only, each released at commit time + delay.
    if (ev.move && ev.move.ply > entry.maxPly) {
      entry.maxPly = ev.move.ply
      if (ev.end) entry.endScheduled = true
      this.schedule(client, entry, spectateFromEvent(ev), ev.serverTs + entry.delayMs)
    } else if (ev.end && !entry.endScheduled) {
      // The move itself was already scheduled from the snapshot; the result still needs to go out.
      entry.endScheduled = true
      this.schedule(client, entry, { ...spectateFromEvent(ev), move: undefined }, ev.serverTs + entry.delayMs)
    }
  }

  schedule(client: ClientConn, entry: GameEntry, msg: unknown, atWallMs: number): void {
    const t = setTimeout(() => {
      entry.timers.delete(t)
      client.send(msg)
    }, Math.max(0, atWallMs - Date.now()))
    entry.timers.add(t)
  }

  private broadcastAll(msg: unknown): void {
    const seen = new Set<ClientConn>()
    for (const set of this.members.values()) {
      for (const c of set) {
        if (seen.has(c)) continue
        seen.add(c)
        c.send(msg)
      }
    }
  }

  /** Publishes local spectator counts to Valkey and pushes the summed count to every local socket on the game. */
  startCounts(): void {
    this.countTimer = setInterval(() => void this.publishCounts().catch((err) => logger.warn({ err: err.message }, 'spectator count failed')), config.spectators.countIntervalMs)
  }

  stop(): void {
    if (this.countTimer) clearInterval(this.countTimer)
  }

  private async publishCounts(): Promise<void> {
    const now = Date.now()
    const pipeline = this.redis.pipeline()
    const games = this.gamesWithMembers()
    for (const gameId of games) {
      const watchers = [...(this.members.get(gameId) ?? [])].filter((c) => c.games.get(gameId)?.role === 'watch').length
      if (watchers > 0) {
        pipeline.hset(keys.spectators(gameId), this.gatewayName, `${watchers}:${now}`).pexpire(keys.spectators(gameId), 60_000)
        this.reported.add(gameId)
      } else if (this.reported.has(gameId)) {
        pipeline.hdel(keys.spectators(gameId), this.gatewayName)
        this.reported.delete(gameId)
      }
    }
    for (const gameId of [...this.reported]) {
      if (!this.members.has(gameId)) {
        pipeline.hdel(keys.spectators(gameId), this.gatewayName)
        this.reported.delete(gameId)
      }
    }
    await pipeline.exec()
    const counts = await spectatorCounts(this.redis, games)
    games.forEach((gameId) => {
      const msg = { type: 'spectators', gameId, count: counts.get(gameId) ?? 0 }
      for (const c of this.members.get(gameId) ?? []) c.send(msg)
    })
  }
}

/** Sums every gateway's fresh count; a gateway that died stops counting after three intervals. */
export async function spectatorCounts(redis: Redis, gameIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (gameIds.length === 0) return out
  const pipeline = redis.pipeline()
  for (const id of gameIds) pipeline.hgetall(keys.spectators(id))
  const results = (await pipeline.exec()) ?? []
  const fresh = Date.now() - 3 * config.spectators.countIntervalMs - 500
  gameIds.forEach((id, i) => {
    const hash = (results[i]?.[1] ?? {}) as Record<string, string>
    let total = 0
    for (const v of Object.values(hash)) {
      const [count, at] = v.split(':').map(Number)
      if (at >= fresh) total += count
    }
    out.set(id, total)
  })
  return out
}
