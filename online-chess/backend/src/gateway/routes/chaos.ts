/**
 * Chaos switches for demos and the e2e run: artificial latency on a user's
 * sockets (every gateway applies it) and a server-side drop of a user's sockets.
 * Anyone can target themselves; admins can target anyone.
 * @module gateway/routes/chaos
 */
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { pool } from '../../shared/db.js'
import { ah, HttpError } from '../../shared/errors.js'
import { requireAuth, userOf } from '../../shared/auth.js'
import { channels, keys, publisher, redis } from '../../shared/redis.js'

async function targetUser(req: Parameters<typeof userOf>[0], username?: string): Promise<string> {
  const me = userOf(req)
  if (!username || username === me.username) return me.id
  if (!me.isAdmin) throw new HttpError(403, 'FORBIDDEN', 'Only admins can target another player')
  const r = await pool.query<{ id: string }>('SELECT id FROM users WHERE username = $1', [username])
  if (!r.rows[0]) throw new HttpError(404, 'NOT_FOUND', 'No such user')
  return r.rows[0].id
}

export const chaosRoutes = Router()
chaosRoutes.use(requireAuth)
chaosRoutes.use((_req, _res, next) => next(config.chaosEnabled ? undefined : new HttpError(403, 'CHAOS_DISABLED', 'Chaos is disabled')))

chaosRoutes.get('/me', ah(async (req, res) => {
  res.json({ latencyMs: Number(await redis().get(keys.chaosLatency(userOf(req).id))) || 0 })
}))

chaosRoutes.post('/latency', ah(async (req, res) => {
  const body = z.object({ ms: z.number().int().min(0).max(10_000), username: z.string().optional() }).parse(req.body)
  const userId = await targetUser(req, body.username)
  if (body.ms === 0) await redis().del(keys.chaosLatency(userId))
  else await redis().set(keys.chaosLatency(userId), String(body.ms), 'EX', 3600)
  res.json({ latencyMs: body.ms })
}))

chaosRoutes.post('/drop', ah(async (req, res) => {
  const body = z.object({ username: z.string().optional() }).parse(req.body ?? {})
  const userId = await targetUser(req, body.username)
  await publisher().publish(channels.control, JSON.stringify({ type: 'drop', userId }))
  res.json({ dropped: true })
}))
