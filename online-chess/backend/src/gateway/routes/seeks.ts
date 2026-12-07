/**
 * Matchmaking: seek in a time-control pool, follow the ticket (its range widens
 * while it waits), cancel it.
 * @module gateway/routes/seeks
 */
import { Router } from 'express'
import { z } from 'zod'
import { ah } from '../../shared/errors.js'
import { requireAuth, userOf } from '../../shared/auth.js'
import { cancelSeek, createSeek, getMine, queueSizes, rangeParams } from '../../matchmaking/store.js'
import type { CommandRouter } from '../router.js'

export function seekRoutes(router: CommandRouter) {
  const r = Router()
  r.use(requireAuth)

  r.post('/', ah(async (req, res) => {
    const { timeControl } = z.object({ timeControl: z.string() }).parse(req.body)
    const ticket = await createSeek(userOf(req).id, timeControl)
    // Paired at once: have a writer load the game so its abort window starts now.
    if (ticket.gameId) void router.claim(ticket.gameId)
    res.status(201).json({ ticket, params: rangeParams })
  }))

  r.get('/mine', ah(async (req, res) => {
    res.json({ ticket: await getMine(userOf(req).id), params: rangeParams })
  }))

  r.delete('/mine', ah(async (req, res) => {
    res.json({ cancelled: await cancelSeek(userOf(req).id) })
  }))

  r.get('/queues', ah(async (_req, res) => {
    res.json({ queues: await queueSizes(), params: rangeParams })
  }))
  return r
}
