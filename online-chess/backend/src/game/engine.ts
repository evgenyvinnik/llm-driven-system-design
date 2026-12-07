/**
 * The game's decision function. Pure: given the writer's state, a command and
 * the time it arrived, it returns what should happen, without mutating anything
 * and without I/O. The writer persists the decision and only then applies it.
 *
 * Ordering rule for simultaneous actions: commands are decided in the order they
 * arrived at the writer, and a flag fall (or the abort deadline) is a virtual
 * event at its deadline. So a command that arrives after the side to move has
 * flagged finds the game already lost on time, even if the flag timer hasn't run.
 * @module game/engine
 */
import type { Chess } from 'chess.js'
import { chargeMove, hasFlagged } from './clock.js'
import { colorOf, opposite, parseUci, positionOutcome, timeoutOutcome, winFor } from './rules.js'
import type {
  AppliedMove,
  ClockView,
  Color,
  Command,
  EndInfo,
  EndReason,
  GameResult,
  GameStatus,
  RejectReason,
  StateView,
} from './types.js'

export interface EngineState {
  gameId: string
  whiteId: string
  blackId: string
  ply: number
  version: number
  status: GameStatus
  result: GameResult | null
  endReason: EndReason | null
  /** Remaining time as of turnStartMono (the side to move's clock runs from there). */
  whiteMs: number
  blackMs: number
  turnStartMono: number
  incrementMs: number
  drawOffer: Color | null
  /** Wall-clock ms; only meaningful while ply < 2. */
  abortDeadlineWall: number | null
  /** How long each side has for its first move. */
  abortWindowMs: number
  appliedMoveIds: Map<string, { ply: number; userId: string }>
}

export interface EngineContext {
  /** Monotonic ms at which the command arrived at the writer. */
  nowMono: number
  nowWall: number
  lagCapMs: number
}

export interface Clocks {
  whiteMs: number
  blackMs: number
}

export type Decision =
  | { kind: 'reject'; reason: RejectReason }
  | { kind: 'duplicate'; ply: number }
  | { kind: 'noop' }
  /** abortDeadlineWall: the new deadline after this move (black's first move gets its own window). */
  | { kind: 'move'; move: AppliedMove; end: EndInfo | null; abortDeadlineWall: number | null }
  /** replyReject: the sender's own command lost (e.g. it arrived after its flag fell). */
  | { kind: 'end'; end: EndInfo; clock: Clocks; replyReject?: RejectReason }
  | { kind: 'draw_offer'; by: Color }
  | { kind: 'draw_declined'; by: Color }

export function sideToMove(chess: Chess): Color {
  return colorOf(chess.turn())
}

export function colorFor(state: EngineState, userId: string): Color | null {
  if (userId === state.whiteId) return 'white'
  if (userId === state.blackId) return 'black'
  return null
}

export function clockRunning(state: EngineState, chess: Chess): Color | null {
  return state.status === 'active' && state.ply >= 2 ? sideToMove(chess) : null
}

/** Remaining times as of nowMono (the running side's clock decremented). */
export function liveClocks(state: EngineState, chess: Chess, nowMono: number): Clocks {
  const running = clockRunning(state, chess)
  const clocks = { whiteMs: state.whiteMs, blackMs: state.blackMs }
  if (!running) return clocks
  const elapsed = Math.max(0, nowMono - state.turnStartMono)
  if (running === 'white') clocks.whiteMs = Math.max(0, Math.round(state.whiteMs - elapsed))
  else clocks.blackMs = Math.max(0, Math.round(state.blackMs - elapsed))
  return clocks
}

export function stateView(state: EngineState, chess: Chess, nowMono: number): StateView {
  const clocks = liveClocks(state, chess, nowMono)
  return {
    gameId: state.gameId,
    status: state.status,
    result: state.result,
    endReason: state.endReason,
    fen: chess.fen(),
    ply: state.ply,
    version: state.version,
    drawOffer: state.drawOffer,
    clock: { ...clocks, running: clockRunning(state, chess) },
  }
}

/** A deadline that has already passed when the command arrived (flag fall or abort). */
function pendingDeadline(state: EngineState, chess: Chess, ctx: EngineContext): Decision | null {
  if (state.status !== 'active') return null
  if (state.ply < 2) {
    if (state.abortDeadlineWall !== null && ctx.nowWall >= state.abortDeadlineWall) {
      return { kind: 'end', end: { status: 'aborted', result: null, reason: 'aborted' }, clock: { whiteMs: state.whiteMs, blackMs: state.blackMs } }
    }
    return null
  }
  const mover = sideToMove(chess)
  const remaining = mover === 'white' ? state.whiteMs : state.blackMs
  if (!hasFlagged(ctx.nowMono - state.turnStartMono, remaining, ctx.lagCapMs)) return null
  const clock = mover === 'white' ? { whiteMs: 0, blackMs: state.blackMs } : { whiteMs: state.whiteMs, blackMs: 0 }
  return { kind: 'end', end: timeoutOutcome(chess, mover), clock }
}

export function decide(state: EngineState, chess: Chess, cmd: Command, ctx: EngineContext): Decision {
  // A retried move is answered from the record, even after the game ended.
  if (cmd.type === 'move') {
    const prior = state.appliedMoveIds.get(cmd.moveId)
    if (prior && prior.userId === cmd.userId) return { kind: 'duplicate', ply: prior.ply }
  }

  const deadline = pendingDeadline(state, chess, ctx)
  if (deadline && deadline.kind === 'end') {
    return cmd.type === 'tick' ? deadline : { ...deadline, replyReject: 'game_over' }
  }
  if (cmd.type === 'tick') return { kind: 'noop' }
  if (state.status !== 'active') return { kind: 'reject', reason: 'game_over' }

  const color = colorFor(state, cmd.userId)
  if (!color) return { kind: 'reject', reason: 'not_a_player' }
  const endNow = (end: EndInfo): Decision => ({ kind: 'end', end, clock: liveClocks(state, chess, ctx.nowMono) })
  const aborted: EndInfo = { status: 'aborted', result: null, reason: 'aborted' }

  switch (cmd.type) {
    case 'move':
      return decideMove(state, chess, cmd, color, ctx)
    case 'resign':
      // Resigning before both sides have moved is an abort: nothing was played.
      if (state.ply < 2) return endNow(aborted)
      return endNow({ status: 'finished', result: winFor(opposite(color)), reason: 'resignation' })
    case 'abort':
      if (state.ply >= 2) return { kind: 'reject', reason: 'too_late_to_abort' }
      return endNow(aborted)
    case 'offer_draw':
      if (state.drawOffer === opposite(color)) return endNow({ status: 'finished', result: '1/2-1/2', reason: 'agreement' })
      if (state.drawOffer === color) return { kind: 'noop' }
      return { kind: 'draw_offer', by: color }
    case 'accept_draw':
      if (state.drawOffer !== opposite(color)) return { kind: 'reject', reason: 'no_draw_offer' }
      return endNow({ status: 'finished', result: '1/2-1/2', reason: 'agreement' })
    case 'decline_draw':
      if (state.drawOffer !== opposite(color)) return { kind: 'reject', reason: 'no_draw_offer' }
      return { kind: 'draw_declined', by: color }
  }
}

function decideMove(
  state: EngineState,
  chess: Chess,
  cmd: Extract<Command, { type: 'move' }>,
  color: Color,
  ctx: EngineContext,
): Decision {
  if (cmd.ply !== state.ply) return { kind: 'reject', reason: 'stale_ply' }
  if (color !== sideToMove(chess)) return { kind: 'reject', reason: 'not_your_turn' }

  const elapsed = Math.max(0, ctx.nowMono - state.turnStartMono)
  const after = { whiteMs: state.whiteMs, blackMs: state.blackMs }
  let lagCreditMs = 0
  let chargedMs = 0
  if (state.ply >= 2) {
    const remaining = color === 'white' ? state.whiteMs : state.blackMs
    const c = chargeMove({ remainingMs: remaining, elapsedMs: elapsed, lagMs: cmd.lagMs, capMs: ctx.lagCapMs, incrementMs: state.incrementMs })
    if (c.flagged) {
      const clock = color === 'white' ? { whiteMs: 0, blackMs: state.blackMs } : { whiteMs: state.whiteMs, blackMs: 0 }
      return { kind: 'end', end: timeoutOutcome(chess, color), clock, replyReject: 'flagged' }
    }
    lagCreditMs = c.creditMs
    chargedMs = c.chargedMs
    if (color === 'white') after.whiteMs = c.remainingAfterMs
    else after.blackMs = c.remainingAfterMs
  }

  const parsed = parseUci(cmd.uci)
  if (!parsed) return { kind: 'reject', reason: 'illegal_move' }
  let san: string
  let fen: string
  let end: EndInfo | null
  try {
    san = chess.move(parsed).san
  } catch {
    return { kind: 'reject', reason: 'illegal_move' }
  }
  try {
    fen = chess.fen()
    end = positionOutcome(chess)
  } finally {
    chess.undo()
  }

  const move: AppliedMove = {
    ply: state.ply + 1,
    uci: cmd.uci,
    san,
    fen,
    color,
    moveId: cmd.moveId,
    byUserId: cmd.userId,
    thinkMs: Math.round(elapsed),
    lagCreditMs,
    chargedMs,
    whiteMs: after.whiteMs,
    blackMs: after.blackMs,
  }
  const abortDeadlineWall = move.ply === 1 && !end ? ctx.nowWall + state.abortWindowMs : null
  return { kind: 'move', move, end, abortDeadlineWall }
}

/**
 * Applies a decision that has been persisted. `commitMono` is when the commit
 * finished: the next player's clock starts then, once the move can be seen.
 */
export function applyDecision(state: EngineState, chess: Chess, d: Decision, commitMono: number): void {
  switch (d.kind) {
    case 'move': {
      chess.move(parseUci(d.move.uci)!)
      state.ply = d.move.ply
      state.version += 1
      state.whiteMs = d.move.whiteMs
      state.blackMs = d.move.blackMs
      state.turnStartMono = commitMono
      state.abortDeadlineWall = d.abortDeadlineWall
      // A move by the player who was offered a draw declines it.
      if (state.drawOffer && state.drawOffer !== d.move.color) state.drawOffer = null
      state.appliedMoveIds.set(d.move.moveId, { ply: d.move.ply, userId: d.move.byUserId })
      if (d.end) finish(state, d.end)
      return
    }
    case 'end':
      state.version += 1
      state.whiteMs = d.clock.whiteMs
      state.blackMs = d.clock.blackMs
      finish(state, d.end)
      return
    case 'draw_offer':
      state.version += 1
      state.drawOffer = d.by
      return
    case 'draw_declined':
      state.version += 1
      state.drawOffer = null
      return
    default:
      return
  }
}

function finish(state: EngineState, end: EndInfo): void {
  state.status = end.status
  state.result = end.result
  state.endReason = end.reason
  state.drawOffer = null
}

export function clockView(state: EngineState, chess: Chess): ClockView {
  return { whiteMs: state.whiteMs, blackMs: state.blackMs, running: clockRunning(state, chess) }
}
