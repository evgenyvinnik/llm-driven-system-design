/**
 * Profiles: ratings per category, rating history and recent games.
 * @module gateway/routes/users
 */
import { Router } from 'express'
import { pool } from '../../shared/db.js'
import { ah, HttpError } from '../../shared/errors.js'
import { requireAuth } from '../../shared/auth.js'

export const userRoutes = Router()
userRoutes.use(requireAuth)

userRoutes.get('/:username', ah(async (req, res) => {
  const u = await pool.query<{ id: string; username: string; display_name: string; is_bot: boolean; created_at: Date }>(
    'SELECT id, username, display_name, is_bot, created_at FROM users WHERE username = $1',
    [req.params.username],
  )
  const user = u.rows[0]
  if (!user) throw new HttpError(404, 'NOT_FOUND', 'No such player')
  const ratings = await pool.query<{ category: string; rating: number; rd: number; games_played: number }>(
    'SELECT category, rating, rd, games_played FROM ratings WHERE user_id = $1 ORDER BY category',
    [user.id],
  )
  const history = await pool.query<{ game_id: string; category: string; rating_before: number; rating_after: number; created_at: Date }>(
    'SELECT game_id, category, rating_before, rating_after, created_at FROM rating_history WHERE user_id = $1 ORDER BY created_at, game_id',
    [user.id],
  )
  const record = await pool.query<{ wins: string; losses: string; draws: string }>(
    `SELECT count(*) FILTER (WHERE (white_id = $1 AND result = '1-0') OR (black_id = $1 AND result = '0-1')) AS wins,
            count(*) FILTER (WHERE (white_id = $1 AND result = '0-1') OR (black_id = $1 AND result = '1-0')) AS losses,
            count(*) FILTER (WHERE result = '1/2-1/2') AS draws
     FROM games WHERE (white_id = $1 OR black_id = $1) AND status = 'finished'`,
    [user.id],
  )
  res.json({
    user: { id: user.id, username: user.username, displayName: user.display_name, isBot: user.is_bot, createdAt: user.created_at.toISOString() },
    ratings: ratings.rows.map((r) => ({ category: r.category, rating: Math.round(r.rating), rd: Math.round(r.rd), gamesPlayed: r.games_played })),
    history: history.rows.map((h) => ({
      gameId: h.game_id,
      category: h.category,
      before: Math.round(h.rating_before),
      after: Math.round(h.rating_after),
      at: h.created_at.toISOString(),
    })),
    record: { wins: Number(record.rows[0].wins), losses: Number(record.rows[0].losses), draws: Number(record.rows[0].draws) },
  })
}))
