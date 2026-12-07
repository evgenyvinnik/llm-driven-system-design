/**
 * The single serialized writer for one game. Every command (a move, a
 * resignation, a draw offer, a timer firing) goes through one promise chain, so
 * there is exactly one order of events per game. Each command is stamped with its
 * arrival time *before* it waits in the chain, so queueing inside the writer is
 * never charged to a player's clock.
 *
 * Decide (pure) → persist (fenced) → apply → publish → re-arm timers. A decision
 * that fails to persist is not applied, so memory never runs ahead of PostgreSQL.
 * @module game-service/writer
 */
import { performance } from 'node:perf_hooks'
import type { Chess } from 'chess.js'
import { chooseMove, type BotStyle } from '../game/bot-policy.js'
import { msUntilFlag } from '../game/clock.js'
import {
  applyDecision,
  clockView,
  decide,
  sideToMove,
  stateView,
  type Decision,
  type EngineState,
} from '../game/engine.js'
import type { Command, CommandResult, GameEvent } from '../game/types.js'
import { commandDuration, gameEnds } from '../shared/metrics.js'
import { logger } from '../shared/logger.js'
import { FencedError, type Change, type PersistOutcome } from './repo.js'

export interface WriterDeps {
  instanceId: string
  lagCapMs: number
  botThinkMs: number
  /** User id → bot style for house bots in this game. */
  bots: Map<string, BotStyle>
  persist: (prevVersion: number, change: Change) => Promise<PersistOutcome>
  publish: (event: GameEvent) => void
  onEnded: () => void
  onFenced: () => void
}

type Stamped = Command & { receivedMono: number; receivedWall: number }

export class GameWriter {
  private chain: Promise<unknown> = Promise.resolve()
  private timers: NodeJS.Timeout[] = []
  private stopped = false

  constructor(
    private readonly deps: WriterDeps,
    readonly state: EngineState,
    readonly chess: Chess,
  ) {}

  get gameId(): string {
    return this.state.gameId
  }

  isStopped(): boolean {
    return this.stopped
  }

  submit(cmd: Command): Promise<CommandResult> {
    const stamped: Stamped = { ...cmd, receivedMono: performance.now(), receivedWall: Date.now() }
    const run = this.chain.then(() => this.process(stamped))
    this.chain = run.catch(() => undefined)
    return run
  }

  /** Stops timers and refuses further commands (lease lost, fenced or released). */
  stop(): void {
    this.stopped = true
    this.clearTimers()
  }

  view() {
    return stateView(this.state, this.chess, performance.now())
  }

  private async process(cmd: Stamped): Promise<CommandResult> {
    if (this.stopped) return { status: 'not_owner' }
    const started = performance.now()
    const writer = this.deps.instanceId
    const decision = decide(this.state, this.chess, cmd, {
      nowMono: cmd.receivedMono,
      nowWall: cmd.receivedWall,
      lagCapMs: this.deps.lagCapMs,
    })
    const done = (outcome: string) => commandDuration.observe({ type: cmd.type, outcome }, (performance.now() - started) / 1000)

    switch (decision.kind) {
      case 'reject':
        done('rejected')
        return { status: 'rejected', reason: decision.reason, state: this.view(), writer }
      case 'duplicate':
        done('duplicate')
        return { status: 'duplicate', ply: decision.ply, writer }
      case 'noop':
        done('noop')
        return { status: 'ok', writer }
    }

    let outcome: PersistOutcome
    try {
      outcome = await this.deps.persist(this.state.version, this.changeFor(decision, cmd))
    } catch (err) {
      if (err instanceof FencedError) {
        done('fenced')
        logger.warn({ gameId: this.gameId }, 'write fenced: another writer took this game')
        this.stop()
        this.deps.onFenced()
        return { status: 'not_owner' }
      }
      done('error')
      logger.error({ err, gameId: this.gameId }, 'persist failed; decision not applied')
      return { status: 'error', reason: 'storage_unavailable' }
    }

    applyDecision(this.state, this.chess, decision, performance.now())
    this.deps.publish(this.eventFor(decision, outcome))
    this.armTimers()
    const ended = this.state.status !== 'active'
    if (ended) {
      gameEnds.inc({ reason: this.state.endReason ?? 'unknown' })
      this.deps.onEnded()
    }
    done('applied')

    if (decision.kind === 'end' && decision.replyReject) {
      return { status: 'rejected', reason: decision.replyReject, state: this.view(), writer }
    }
    if (cmd.type === 'tick') return { status: 'ok', writer }
    return {
      status: 'applied',
      ply: this.state.ply,
      version: this.state.version,
      clock: clockView(this.state, this.chess),
      writer,
      lagCreditMs: decision.kind === 'move' ? decision.move.lagCreditMs : undefined,
    }
  }

  private changeFor(d: Exclude<Decision, { kind: 'reject' | 'duplicate' | 'noop' }>, cmd: Stamped): Change {
    const s = this.state
    const base: Change = {
      fen: this.chess.fen(),
      ply: s.ply,
      whiteMs: s.whiteMs,
      blackMs: s.blackMs,
      drawOffer: s.drawOffer,
      abortDeadlineWall: s.abortDeadlineWall,
      nowWall: Date.now(),
    }
    switch (d.kind) {
      case 'move':
        return {
          ...base,
          fen: d.move.fen,
          ply: d.move.ply,
          whiteMs: d.move.whiteMs,
          blackMs: d.move.blackMs,
          drawOffer: s.drawOffer && s.drawOffer !== d.move.color ? null : s.drawOffer,
          abortDeadlineWall: d.abortDeadlineWall,
          move: d.move,
          end: d.end ?? undefined,
          clientTs: cmd.type === 'move' ? cmd.clientTs : undefined,
        }
      case 'end':
        return { ...base, whiteMs: d.clock.whiteMs, blackMs: d.clock.blackMs, drawOffer: null, end: d.end }
      case 'draw_offer':
        return { ...base, drawOffer: d.by }
      case 'draw_declined':
        return { ...base, drawOffer: null }
    }
  }

  private eventFor(d: Decision, outcome: PersistOutcome): GameEvent {
    const s = this.state
    const event: GameEvent = {
      type: 'event',
      gameId: s.gameId,
      version: s.version,
      kind: 'move',
      serverTs: Date.now(),
      fen: this.chess.fen(),
      ply: s.ply,
      drawOffer: s.drawOffer,
      clock: clockView(s, this.chess),
      writer: this.deps.instanceId,
    }
    if (d.kind === 'move') event.move = d.move
    else if (d.kind === 'end') event.kind = 'end'
    else if (d.kind === 'draw_offer') Object.assign(event, { kind: 'draw_offer', by: d.by })
    else if (d.kind === 'draw_declined') Object.assign(event, { kind: 'draw_declined', by: d.by })
    if (s.status !== 'active') {
      event.end = { status: s.status, result: s.result, reason: s.endReason!, ratingDiffs: outcome.ratingDiffs }
    }
    return event
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
  }

  /** Flag timer, abort timer and the house bot's move. Re-armed after every change. */
  armTimers(): void {
    this.clearTimers()
    const s = this.state
    if (this.stopped || s.status !== 'active') return
    const tick = () => void this.submit({ type: 'tick' })
    if (s.ply < 2) {
      if (s.abortDeadlineWall !== null) this.timers.push(setTimeout(tick, Math.max(0, s.abortDeadlineWall - Date.now()) + 2))
    } else {
      const remaining = sideToMove(this.chess) === 'white' ? s.whiteMs : s.blackMs
      const elapsed = performance.now() - s.turnStartMono
      this.timers.push(setTimeout(tick, msUntilFlag(elapsed, remaining, this.deps.lagCapMs)))
    }
    const mover = sideToMove(this.chess) === 'white' ? s.whiteId : s.blackId
    const style = this.deps.bots.get(mover)
    if (style) {
      this.timers.push(
        setTimeout(() => {
          const uci = chooseMove(this.chess, style)
          if (!uci) return
          void this.submit({ type: 'move', userId: mover, moveId: `bot:${s.gameId}:${s.ply}`, ply: s.ply, uci })
        }, this.deps.botThinkMs),
      )
    }
  }
}
