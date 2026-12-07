/**
 * Snapshots read from PostgreSQL, mapped to camelCase DTOs.
 *
 * A player's snapshot is the current state plus the moves after the ply the
 * client already has. A spectator's snapshot is the state as it was `delay` ago:
 * moves newer than the cutoff, a draw offer and an unannounced result are
 * withheld, both over the socket and over REST. The delay is enforced here on the
 * server, so reading the socket or the API can't get around it.
 * @module gateway/snapshot
 */
import { pool } from '../shared/db.js'
import type { ClockView, Color, EndReason, GameResult, GameStatus } from '../game/types.js'

export interface GameRowFull {
  id: string
  white_id: string
  black_id: string
  white_username: string
  black_username: string
  white_display: string
  black_display: string
  white_is_bot: boolean
  black_is_bot: boolean
  time_control: string
  base_ms: number
  increment_ms: number
  category: string
  rated: boolean
  source: string
  status: GameStatus
  result: GameResult | null
  end_reason: EndReason | null
  initial_fen: string
  fen: string
  ply: number
  version: number
  white_ms: number
  black_ms: number
  clock_at: Date
  abort_deadline: Date | null
  draw_offer: Color | null
  spectator_delay_ms: number
  writer_instance: string | null
  writer_token: string
  white_rating: number | null
  black_rating: number | null
  white_rating_diff: number | null
  black_rating_diff: number | null
  created_at: Date
  ended_at: Date | null
}

export interface MoveRowFull {
  ply: number
  uci: string
  san: string
  fen_after: string
  client_move_id: string
  think_ms: number
  lag_credit_ms: number
  charged_ms: number
  white_ms: number
  black_ms: number
  server_ts: Date
}

export interface PlayerDTO {
  id: string
  username: string
  displayName: string
  rating: number | null
  ratingDiff: number | null
  isBot: boolean
}

export interface MoveDTO {
  ply: number
  uci: string
  san: string
  fen: string
  color: Color
  moveId: string
  thinkMs: number
  lagCreditMs: number
  chargedMs: number
  whiteMs: number
  blackMs: number
  serverTs: string
}

export interface GameDTO {
  id: string
  white: PlayerDTO
  black: PlayerDTO
  timeControl: string
  baseMs: number
  incrementMs: number
  category: string
  rated: boolean
  source: string
  status: GameStatus
  result: GameResult | null
  endReason: EndReason | null
  initialFen: string
  fen: string
  ply: number
  version: number
  drawOffer: Color | null
  spectatorDelayMs: number
  writerInstance: string | null
  writerToken: number
  clock: ClockView
  abortDeadline: string | null
  createdAt: string
  endedAt: string | null
  /** For a spectator view: the wall-clock time the view represents. */
  asOf: string | null
}

export const GAME_SELECT = `
  SELECT g.*, w.username AS white_username, w.display_name AS white_display, w.is_bot AS white_is_bot,
         b.username AS black_username, b.display_name AS black_display, b.is_bot AS black_is_bot
  FROM games g JOIN users w ON w.id = g.white_id JOIN users b ON b.id = g.black_id`

export async function fetchGame(gameId: string): Promise<GameRowFull | null> {
  const r = await pool.query<GameRowFull>(`${GAME_SELECT} WHERE g.id = $1`, [gameId])
  return r.rows[0] ?? null
}

export async function fetchMoves(gameId: string, sincePly = 0): Promise<MoveRowFull[]> {
  const r = await pool.query<MoveRowFull>(
    `SELECT ply, uci, san, fen_after, client_move_id, think_ms, lag_credit_ms, charged_ms, white_ms, black_ms, server_ts
     FROM moves WHERE game_id = $1 AND ply > $2 ORDER BY ply`,
    [gameId, sincePly],
  )
  return r.rows
}

export function sideToMoveOf(fen: string): Color {
  return fen.split(' ')[1] === 'b' ? 'black' : 'white'
}

export function toMoveDto(m: MoveRowFull, initialFen: string): MoveDTO {
  // Ply 1 is played by the side to move in the initial position.
  const first = sideToMoveOf(initialFen)
  const color: Color = m.ply % 2 === 1 ? first : first === 'white' ? 'black' : 'white'
  return {
    ply: m.ply,
    uci: m.uci,
    san: m.san,
    fen: m.fen_after,
    color,
    moveId: m.client_move_id,
    thinkMs: m.think_ms,
    lagCreditMs: m.lag_credit_ms,
    chargedMs: m.charged_ms,
    whiteMs: m.white_ms,
    blackMs: m.black_ms,
    serverTs: m.server_ts.toISOString(),
  }
}

function player(row: GameRowFull, side: Color): PlayerDTO {
  const w = side === 'white'
  return {
    id: w ? row.white_id : row.black_id,
    username: w ? row.white_username : row.black_username,
    displayName: w ? row.white_display : row.black_display,
    rating: w ? row.white_rating : row.black_rating,
    ratingDiff: w ? row.white_rating_diff : row.black_rating_diff,
    isBot: w ? row.white_is_bot : row.black_is_bot,
  }
}

/** Remaining times as of nowMs: the side to move's clock has been running since clock_at. */
export function liveClock(row: Pick<GameRowFull, 'status' | 'ply' | 'fen' | 'white_ms' | 'black_ms' | 'clock_at'>, nowMs: number): ClockView {
  const running = row.status === 'active' && row.ply >= 2 ? sideToMoveOf(row.fen) : null
  const clock: ClockView = { whiteMs: row.white_ms, blackMs: row.black_ms, running }
  if (running) {
    const elapsed = Math.max(0, nowMs - row.clock_at.getTime())
    if (running === 'white') clock.whiteMs = Math.max(0, row.white_ms - elapsed)
    else clock.blackMs = Math.max(0, row.black_ms - elapsed)
  }
  return clock
}

export function toGameDto(row: GameRowFull, nowMs: number): GameDTO {
  return {
    id: row.id,
    white: player(row, 'white'),
    black: player(row, 'black'),
    timeControl: row.time_control,
    baseMs: row.base_ms,
    incrementMs: row.increment_ms,
    category: row.category,
    rated: row.rated,
    source: row.source,
    status: row.status,
    result: row.result,
    endReason: row.end_reason,
    initialFen: row.initial_fen,
    fen: row.fen,
    ply: row.ply,
    version: row.version,
    drawOffer: row.draw_offer,
    spectatorDelayMs: row.spectator_delay_ms,
    writerInstance: row.writer_instance,
    writerToken: Number(row.writer_token),
    clock: liveClock(row, nowMs),
    abortDeadline: row.abort_deadline?.toISOString() ?? null,
    createdAt: row.created_at.toISOString(),
    endedAt: row.ended_at?.toISOString() ?? null,
    asOf: null,
  }
}

export interface DelayedView {
  game: GameDTO
  visible: MoveRowFull[]
  /** Moves already made but not yet visible: release each at serverTs + delay. */
  pending: MoveRowFull[]
  /** When the end becomes visible (wall ms), if the game has ended but not yet for spectators. */
  endVisibleAt: number | null
}

/** The game as a spectator may see it at nowMs. Pure. */
export function delayedView(row: GameRowFull, moves: MoveRowFull[], delayMs: number, nowMs: number): DelayedView {
  const cutoff = nowMs - delayMs
  const visible = moves.filter((m) => m.server_ts.getTime() <= cutoff)
  const pending = moves.filter((m) => m.server_ts.getTime() > cutoff)
  const endedVisible = row.status !== 'active' && row.ended_at !== null && row.ended_at.getTime() <= cutoff
  const last = visible[visible.length - 1]
  const fen = last ? last.fen_after : row.initial_fen
  const ply = last ? last.ply : 0
  const base = toGameDto(row, nowMs)
  const status: GameStatus = endedVisible ? row.status : 'active'
  const clockAt = last ? last.server_ts : row.created_at
  const clock = endedVisible
    ? { whiteMs: row.white_ms, blackMs: row.black_ms, running: null }
    : liveClock(
        { status: 'active', ply, fen, white_ms: last ? last.white_ms : row.base_ms, black_ms: last ? last.black_ms : row.base_ms, clock_at: clockAt },
        cutoff,
      )
  const game: GameDTO = {
    ...base,
    status,
    result: endedVisible ? row.result : null,
    endReason: endedVisible ? row.end_reason : null,
    fen,
    ply,
    drawOffer: null,
    clock,
    endedAt: endedVisible ? base.endedAt : null,
    white: { ...base.white, ratingDiff: endedVisible ? base.white.ratingDiff : null },
    black: { ...base.black, ratingDiff: endedVisible ? base.black.ratingDiff : null },
    asOf: new Date(cutoff).toISOString(),
  }
  const endVisibleAt = row.status !== 'active' && !endedVisible && row.ended_at ? row.ended_at.getTime() + delayMs : null
  return { game, visible, pending, endVisibleAt }
}

export function isParticipant(row: Pick<GameRowFull, 'white_id' | 'black_id'>, userId: string | undefined): boolean {
  return !!userId && (row.white_id === userId || row.black_id === userId)
}

/** Does this viewer get the delayed view? Players never; others until the delay has passed after the end. */
export function needsDelay(row: GameRowFull, userId: string | undefined, nowMs: number): boolean {
  if (isParticipant(row, userId)) return false
  if (row.spectator_delay_ms <= 0) return false
  if (row.status === 'active') return true
  return row.ended_at !== null && row.ended_at.getTime() > nowMs - row.spectator_delay_ms
}
