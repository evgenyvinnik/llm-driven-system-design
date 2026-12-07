/**
 * Games over REST: live games to watch, the archive, one game (delay-filtered for
 * non-players while it's live), your active games, and a game against a house bot.
 * @module gateway/routes/games
 */
import { Router } from 'express'
import { z } from 'zod'
import { pool } from '../../shared/db.js'
import { ah, HttpError } from '../../shared/errors.js'
import { requireAuth, userOf } from '../../shared/auth.js'
import { redis } from '../../shared/redis.js'
import { createGame } from '../../game/create.js'
import { findTimeControl } from '../../game/rules.js'
import { spectatorCounts } from '../fanout.js'
import type { CommandRouter } from '../router.js'
import { delayedView, fetchGame, fetchMoves, GAME_SELECT, needsDelay, toGameDto, toMoveDto, type GameRowFull } from '../snapshot.js'

function summary(row: GameRowFull, nowMs: number) {
  const g = toGameDto(row, nowMs)
  return {
    id: g.id,
    white: g.white,
    black: g.black,
    timeControl: g.timeControl,
    category: g.category,
    rated: g.rated,
    source: g.source,
    status: g.status,
    result: g.result,
    endReason: g.endReason,
    ply: g.ply,
    createdAt: g.createdAt,
    endedAt: g.endedAt,
    writerInstance: g.writerInstance,
    spectatorDelayMs: g.spectatorDelayMs,
  }
}

export function gameRoutes(router: CommandRouter) {
  const r = Router()
  r.use(requireAuth)

  r.get('/live', ah(async (_req, res) => {
    const rows = await pool.query<GameRowFull>(`${GAME_SELECT} WHERE g.status = 'active' ORDER BY g.created_at DESC LIMIT 50`)
    const counts = await spectatorCounts(redis(), rows.rows.map((g) => g.id))
    const now = Date.now()
    // The live list shows players and a ply count from before the delay, so it can't leak the position.
    res.json({
      games: rows.rows.map((g) => ({ ...summary(g, now), ply: undefined, spectators: counts.get(g.id) ?? 0 })),
    })
  }))

  r.get('/mine/active', ah(async (req, res) => {
    const me = userOf(req).id
    const rows = await pool.query<GameRowFull>(`${GAME_SELECT} WHERE g.status = 'active' AND (g.white_id = $1 OR g.black_id = $1) ORDER BY g.created_at DESC LIMIT 20`, [me])
    const now = Date.now()
    res.json({ games: rows.rows.map((g) => summary(g, now)) })
  }))

  r.get('/', ah(async (req, res) => {
    const q = z.object({ user: z.string().optional(), limit: z.coerce.number().int().min(1).max(100).default(40) }).parse(req.query)
    const params: unknown[] = [q.limit]
    let where = `g.status <> 'active'`
    if (q.user) {
      params.push(q.user)
      where += ` AND (w.username = $2 OR b.username = $2)`
    }
    const rows = await pool.query<GameRowFull>(`${GAME_SELECT} WHERE ${where} ORDER BY g.ended_at DESC NULLS LAST LIMIT $1`, params)
    const now = Date.now()
    // A game that ended inside the broadcast delay isn't in the archive for non-players yet.
    const me = userOf(req).id
    res.json({ games: rows.rows.filter((g) => !needsDelay(g, me, now)).map((g) => summary(g, now)) })
  }))

  r.get('/:id', ah(async (req, res) => {
    const row = await fetchGame(req.params.id)
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'No such game')
    const now = Date.now()
    const moves = await fetchMoves(row.id, 0)
    if (needsDelay(row, userOf(req).id, now)) {
      const view = delayedView(row, moves, row.spectator_delay_ms, now)
      res.json({ game: view.game, moves: view.visible.map((m) => toMoveDto(m, row.initial_fen)), delayed: true })
      return
    }
    res.json({ game: toGameDto(row, now), moves: moves.map((m) => toMoveDto(m, row.initial_fen)), delayed: false })
  }))

  /** Play a house bot (unrated). The bot's moves are made by the game's writer. */
  r.post('/bot', ah(async (req, res) => {
    const body = z.object({ timeControl: z.string(), bot: z.enum(['greedy-bot', 'random-bot']).default('greedy-bot'), color: z.enum(['white', 'black', 'random']).default('random') }).parse(req.body)
    const tc = findTimeControl(body.timeControl)
    if (!tc) throw new HttpError(400, 'UNKNOWN_TIME_CONTROL', 'No such time control')
    const bot = await pool.query<{ id: string }>('SELECT id FROM users WHERE username = $1 AND is_bot', [body.bot])
    if (!bot.rows[0]) throw new HttpError(404, 'NO_BOT', 'House bot missing; run the seed')
    const me = userOf(req).id
    const color = body.color === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : body.color
    const [whiteId, blackId] = color === 'white' ? [me, bot.rows[0].id] : [bot.rows[0].id, me]
    const gameId = await createGame(pool, { whiteId, blackId, baseMs: tc.baseMs, incrementMs: tc.incrementMs, rated: false, source: 'bot' })
    void router.claim(gameId)
    res.status(201).json({ gameId })
  }))
  return r
}
