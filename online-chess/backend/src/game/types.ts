/**
 * Types shared by the writer, the gateway and the scripts. The wire format of
 * events and acks is defined here once.
 * @module game/types
 */

export type Color = 'white' | 'black'
export type GameStatus = 'active' | 'finished' | 'aborted'
export type GameResult = '1-0' | '0-1' | '1/2-1/2'
export type EndReason =
  | 'checkmate'
  | 'stalemate'
  | 'threefold_repetition'
  | 'fifty_move_rule'
  | 'insufficient_material'
  | 'resignation'
  | 'agreement'
  | 'timeout'
  | 'timeout_vs_insufficient_material'
  | 'aborted'

export interface EndInfo {
  status: GameStatus
  result: GameResult | null
  reason: EndReason
}

export interface ClockView {
  whiteMs: number
  blackMs: number
  /** The side whose clock is running, or null before ply 2 and after the end. */
  running: Color | null
}

export type ClientCommand =
  | { type: 'move'; userId: string; moveId: string; ply: number; uci: string; lagMs?: number; clientTs?: number }
  | { type: 'resign'; userId: string }
  | { type: 'offer_draw'; userId: string }
  | { type: 'accept_draw'; userId: string }
  | { type: 'decline_draw'; userId: string }
  | { type: 'abort'; userId: string }

/** A timer firing inside the writer: flag fall, abort deadline. */
export type TimerCommand = { type: 'tick' }

export type Command = ClientCommand | TimerCommand

export type RejectReason =
  | 'game_over'
  | 'not_a_player'
  | 'stale_ply'
  | 'not_your_turn'
  | 'illegal_move'
  | 'flagged'
  | 'no_draw_offer'
  | 'too_late_to_abort'

export interface AppliedMove {
  ply: number
  uci: string
  san: string
  fen: string
  color: Color
  moveId: string
  byUserId: string
  thinkMs: number
  lagCreditMs: number
  chargedMs: number
  whiteMs: number
  blackMs: number
}

/** Public, client-safe view of the writer's state, attached to rejections. */
export interface StateView {
  gameId: string
  status: GameStatus
  result: GameResult | null
  endReason: EndReason | null
  fen: string
  ply: number
  version: number
  drawOffer: Color | null
  clock: ClockView
}

export type CommandResult =
  | { status: 'applied'; ply: number; version: number; clock: ClockView; writer: string; lagCreditMs?: number }
  | { status: 'duplicate'; ply: number; writer: string }
  | { status: 'rejected'; reason: RejectReason; state: StateView; writer: string }
  | { status: 'ok'; writer: string }
  | { status: 'not_owner'; owner?: string }
  | { status: 'lease_busy'; owner?: string }
  | { status: 'not_found' }
  | { status: 'error'; reason: string }

export type EventKind = 'move' | 'draw_offer' | 'draw_declined' | 'end' | 'writer'

/** Published by the writer on the game channel after the change commits. */
export interface GameEvent {
  type: 'event'
  gameId: string
  version: number
  kind: EventKind
  /** Writer wall-clock ms at commit; spectators are released at serverTs + delay. */
  serverTs: number
  fen: string
  ply: number
  drawOffer: Color | null
  clock: ClockView
  move?: AppliedMove
  by?: Color
  end?: EndInfo & { ratingDiffs?: { white: number; black: number } | null }
  writer?: string
  outageCreditMs?: number
}
