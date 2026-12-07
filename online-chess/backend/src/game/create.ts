/**
 * Creates a game row. Used by matchmaking, house-bot games, admin test games and
 * the seed. The game has no writer yet: the first command or the orphan sweep
 * of a game service claims it.
 * @module game/create
 */
import { Chess } from 'chess.js'
import type { Queryable } from '../shared/db.js'
import { config } from '../shared/config.js'
import { newId } from '../shared/ids.js'
import { ensureRatingRows } from '../ratings/apply.js'
import { categoryOf, START_FEN, timeControlLabel } from './rules.js'

export interface NewGame {
  id?: string
  whiteId: string
  blackId: string
  baseMs: number
  incrementMs: number
  rated?: boolean
  initialFen?: string
  spectatorDelayMs?: number
  abortMs?: number
  botThinkMs?: number | null
  source: 'matchmaking' | 'bot' | 'admin' | 'seed' | 'exhibition'
  createdAt?: Date
}

export async function createGame(db: Queryable, g: NewGame): Promise<string> {
  const id = g.id ?? newId('g')
  const fen = g.initialFen ?? START_FEN
  new Chess(fen) // throws on an invalid FEN
  const category = categoryOf(g.baseMs, g.incrementMs)
  await ensureRatingRows(db, [g.whiteId, g.blackId], category)
  const createdAt = g.createdAt ?? new Date()
  const abortDeadline = new Date(createdAt.getTime() + (g.abortMs ?? config.clock.abortMs))
  await db.query(
    `INSERT INTO games (id, white_id, black_id, time_control, base_ms, increment_ms, category, rated, source,
       initial_fen, fen, white_ms, black_ms, clock_at, abort_deadline, abort_ms, spectator_delay_ms, bot_think_ms,
       white_rating, black_rating, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10, $5, $5, $11, $12, $15, $13, $14,
       (SELECT round(rating) FROM ratings WHERE user_id = $2 AND category = $7),
       (SELECT round(rating) FROM ratings WHERE user_id = $3 AND category = $7), $11)`,
    [
      id,
      g.whiteId,
      g.blackId,
      timeControlLabel(g.baseMs, g.incrementMs),
      g.baseMs,
      g.incrementMs,
      category,
      g.rated ?? true,
      g.source,
      fen,
      createdAt,
      abortDeadline,
      g.spectatorDelayMs ?? config.spectators.delayMs,
      g.botThinkMs ?? null,
      g.abortMs ?? config.clock.abortMs,
    ],
  )
  return id
}
