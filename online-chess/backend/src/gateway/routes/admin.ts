/**
 * Admin: who writes which game, failovers, queue sizes, gateways; plus test and
 * chaos tools (custom games, crash an instance, re-run a finished game's rating step).
 * @module gateway/routes/admin
 */
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { pool, withTx } from '../../shared/db.js'
import { ah, HttpError } from '../../shared/errors.js'
import { requireAdmin } from '../../shared/auth.js'
import { keys, redis } from '../../shared/redis.js'
import { createGame } from '../../game/create.js'
import { allInstances } from '../../game-service/registry.js'
import { instanceOf } from '../../game-service/lease.js'
import { queueSizes } from '../../matchmaking/store.js'
import { applyRatings } from '../../ratings/apply.js'
import type { CommandRouter } from '../router.js'

export function adminRoutes(router: CommandRouter) {
  const r = Router()
  r.use(requireAdmin)

  r.get('/overview', ah(async (_req, res) => {
    const instances = await allInstances(redis())
    const active = await pool.query<{ id: string; white: string; black: string; ply: number; writer_token: string; writer_instance: string | null; time_control: string; source: string }>(
      `SELECT g.id, w.username AS white, b.username AS black, g.ply, g.writer_token, g.writer_instance, g.time_control, g.source
       FROM games g JOIN users w ON w.id = g.white_id JOIN users b ON b.id = g.black_id
       WHERE g.status = 'active' ORDER BY g.created_at DESC LIMIT 200`,
    )
    const holders = active.rows.length ? await redis().mget(...active.rows.map((g) => keys.lease(g.id))) : []
    const games = active.rows.map((g, i) => ({
      id: g.id,
      white: g.white,
      black: g.black,
      ply: g.ply,
      timeControl: g.time_control,
      source: g.source,
      token: Number(g.writer_token),
      leaseHolder: instanceOf(holders[i]),
      lastWriter: g.writer_instance,
    }))
    const perWriter = new Map<string, number>()
    for (const g of games) if (g.leaseHolder) perWriter.set(g.leaseHolder, (perWriter.get(g.leaseHolder) ?? 0) + 1)
    const failovers = await pool.query<{ id: string; game_id: string; instance_id: string; previous_instance: string | null; token: string; ply: number; outage_credit_ms: number; created_at: Date }>(
      `SELECT id, game_id, instance_id, previous_instance, token, ply, outage_credit_ms, created_at FROM writer_events
       WHERE reason = 'takeover' ORDER BY created_at DESC LIMIT 25`,
    )
    const totals = await pool.query<{ reason: string; n: string }>(`SELECT reason, count(*) AS n FROM writer_events GROUP BY reason`)
    const gatewayNames = ['gw-a', 'gw-b']
    const gw = await redis().mget(...gatewayNames.map((n) => keys.gatewayLive(n)))
    res.json({
      instances: instances.map((i) => ({ ...i, gamesOwned: perWriter.get(i.id) ?? 0 })),
      games,
      failovers: failovers.rows.map((f) => ({
        id: Number(f.id),
        gameId: f.game_id,
        to: f.instance_id,
        from: f.previous_instance,
        token: Number(f.token),
        ply: f.ply,
        outageCreditMs: f.outage_credit_ms,
        at: f.created_at.toISOString(),
      })),
      writerEventTotals: Object.fromEntries(totals.rows.map((t) => [t.reason, Number(t.n)])),
      queues: await queueSizes(),
      gateways: gatewayNames.map((name, i) => ({ name, live: gw[i] !== null, sockets: gw[i] === null ? 0 : Number(gw[i]) })),
      config: { leaseMs: config.lease.ttlMs, renewMs: config.lease.renewMs, lagCapMs: config.clock.lagCapMs, abortMs: config.clock.abortMs },
    })
  }))

  /** Test games: custom clocks, a starting FEN, a spectator delay, an abort window. */
  r.post('/games', ah(async (req, res) => {
    const body = z
      .object({
        white: z.string(),
        black: z.string(),
        baseMs: z.number().int().min(1000).max(3 * 3600_000),
        incrementMs: z.number().int().min(0).max(60_000).default(0),
        initialFen: z.string().optional(),
        spectatorDelayMs: z.number().int().min(0).max(600_000).optional(),
        abortMs: z.number().int().min(1000).max(600_000).optional(),
        botThinkMs: z.number().int().min(50).max(60_000).optional(),
        rated: z.boolean().default(false),
        source: z.enum(['admin', 'exhibition']).default('admin'),
      })
      .parse(req.body)
    const users = await pool.query<{ id: string; username: string }>('SELECT id, username FROM users WHERE username = ANY($1::text[])', [[body.white, body.black]])
    const id = (name: string) => users.rows.find((u) => u.username === name)?.id
    const whiteId = id(body.white)
    const blackId = id(body.black)
    if (!whiteId || !blackId) throw new HttpError(404, 'NOT_FOUND', 'Unknown player')
    let gameId: string
    try {
      gameId = await withTx((c) => createGame(c, { ...body, whiteId, blackId }))
    } catch (err) {
      throw new HttpError(400, 'INVALID_GAME', (err as Error).message)
    }
    const claim = await router.claim(gameId)
    res.status(201).json({ gameId, writer: 'writer' in claim ? claim.writer : null })
  }))

  r.post('/instances/:id/crash', ah(async (req, res) => {
    const target = (await allInstances(redis())).find((i) => i.id === req.params.id && i.live)
    if (!target) throw new HttpError(404, 'NOT_FOUND', 'No live instance with that id')
    const out = await fetch(`${target.url}/internal/chaos/crash`, { method: 'POST', headers: { 'x-internal-token': config.internalToken }, signal: AbortSignal.timeout(2000) })
    res.status(out.status).json(await out.json())
  }))

  /** Re-runs the rating step for a finished game: a no-op when it already ran. */
  r.post('/games/:id/reapply-ratings', ah(async (req, res) => {
    const outcome = await withTx((c) => applyRatings(c, req.params.id))
    res.json(outcome)
  }))
  return r
}
