/**
 * Applies ratings for a finished game, exactly once.
 *
 * The guard is a conditional UPDATE on the game row (ratings_applied false → true)
 * in the same transaction as the rating rows and the history rows. A retried
 * finish, a second writer after a failover, or an admin "reapply" all hit the
 * guard and change nothing. rating_history's (user_id, game_id) primary key is a
 * second guard. Both rating rows are locked in user-id order, so two games ending
 * at once for the same player can't deadlock or lose an update.
 * @module ratings/apply
 */
import type { Queryable } from '../shared/db.js'
import { glicko2Update, scores, type Glicko } from './glicko2.js'

export interface RatingOutcome {
  applied: boolean
  diffs: { white: number; black: number } | null
}

export async function ensureRatingRows(db: Queryable, userIds: string[], category: string): Promise<void> {
  await db.query(
    `INSERT INTO ratings (user_id, category) SELECT u, $2 FROM unnest($1::text[]) AS u
     ON CONFLICT (user_id, category) DO NOTHING`,
    [userIds, category],
  )
}

export async function applyRatings(db: Queryable, gameId: string): Promise<RatingOutcome> {
  const claimed = await db.query<{ white_id: string; black_id: string; category: string; result: '1-0' | '0-1' | '1/2-1/2' }>(
    `UPDATE games SET ratings_applied = TRUE
     WHERE id = $1 AND status = 'finished' AND rated AND NOT ratings_applied AND result IS NOT NULL
     RETURNING white_id, black_id, category, result`,
    [gameId],
  )
  if (claimed.rowCount === 0) return { applied: false, diffs: null }
  const g = claimed.rows[0]
  await ensureRatingRows(db, [g.white_id, g.black_id], g.category)
  const rows = await db.query<{ user_id: string; rating: number; rd: number; volatility: number }>(
    `SELECT user_id, rating, rd, volatility FROM ratings
     WHERE category = $1 AND user_id = ANY($2::text[]) ORDER BY user_id FOR UPDATE`,
    [g.category, [g.white_id, g.black_id]],
  )
  const byId = new Map(rows.rows.map((r) => [r.user_id, { rating: Number(r.rating), rd: Number(r.rd), volatility: Number(r.volatility) }]))
  const white = byId.get(g.white_id) as Glicko
  const black = byId.get(g.black_id) as Glicko
  const s = scores(g.result)
  const newWhite = glicko2Update(white, black, s.white)
  const newBlack = glicko2Update(black, white, s.black)

  for (const [userId, before, after] of [
    [g.white_id, white, newWhite],
    [g.black_id, black, newBlack],
  ] as const) {
    await db.query(
      `UPDATE ratings SET rating = $3, rd = $4, volatility = $5, games_played = games_played + 1, updated_at = now()
       WHERE user_id = $1 AND category = $2`,
      [userId, g.category, after.rating, after.rd, after.volatility],
    )
    await db.query(
      `INSERT INTO rating_history (user_id, game_id, category, rating_before, rating_after, rd_after, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE((SELECT ended_at FROM games WHERE id = $2), now()))`,
      [userId, gameId, g.category, before.rating, after.rating, after.rd],
    )
  }
  const diffs = {
    white: Math.round(newWhite.rating) - Math.round(white.rating),
    black: Math.round(newBlack.rating) - Math.round(black.rating),
  }
  await db.query(`UPDATE games SET white_rating_diff = $2, black_rating_diff = $3 WHERE id = $1`, [gameId, diffs.white, diffs.black])
  return { applied: true, diffs }
}
