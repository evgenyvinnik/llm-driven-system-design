/**
 * The game service's internal HTTP API. Only gateways call it (shared token);
 * clients never reach it. Commands carry the user id the gateway took from the
 * session, never one the client chose.
 * @module game-service/app
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { config } from '../shared/config.js'
import { ah, errorHandler, HttpError } from '../shared/errors.js'
import { registry } from '../shared/metrics.js'
import type { Command } from '../game/types.js'
import type { GameHost } from './host.js'

const userId = z.string().min(1).max(64)
export const commandSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('move'),
    userId,
    moveId: z.string().min(1).max(80),
    ply: z.number().int().min(0),
    uci: z.string().min(4).max(5),
    lagMs: z.number().min(0).max(60_000).optional(),
    clientTs: z.number().optional(),
  }),
  z.object({ type: z.literal('resign'), userId }),
  z.object({ type: z.literal('offer_draw'), userId }),
  z.object({ type: z.literal('accept_draw'), userId }),
  z.object({ type: z.literal('decline_draw'), userId }),
  z.object({ type: z.literal('abort'), userId }),
])

function internalOnly(req: Request, _res: Response, next: NextFunction) {
  if (req.get('x-internal-token') !== config.internalToken) return next(new HttpError(401, 'UNAUTHENTICATED', 'internal endpoint'))
  next()
}

export function createGameServiceApp(host: GameHost, onCrash: () => void = () => process.exit(137)) {
  const app = express()
  app.use(express.json({ limit: '32kb' }))

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', instance: host.self.id, games: host.ownedGames().length })
  })
  app.get('/metrics', ah(async (_req, res) => {
    res.set('Content-Type', registry.contentType)
    res.send(await registry.metrics())
  }))

  app.use('/internal', internalOnly)

  app.post('/internal/games/:id/commands', ah(async (req, res) => {
    const cmd = commandSchema.parse(req.body) as Command
    res.json(await host.command(req.params.id, cmd))
  }))

  /** Loads (claims) a game so its clocks and abort timer run before anyone sends a command. */
  app.post('/internal/games/:id/claim', ah(async (req, res) => {
    const w = await host.writerFor(req.params.id)
    res.json('status' in w ? w : { status: 'ok', writer: host.self.id })
  }))

  app.get('/internal/status', (_req, res) => {
    res.json({
      instance: host.self.id,
      url: host.self.url,
      games: host.ownedGames().map((w) => ({ gameId: w.gameId, ply: w.state.ply, status: w.state.status })),
    })
  })

  /** Chaos: die abruptly, mid-game, without releasing leases. */
  app.post('/internal/chaos/crash', (_req, res) => {
    if (!config.chaosEnabled) throw new HttpError(403, 'CHAOS_DISABLED', 'chaos is disabled')
    res.status(202).json({ status: 'crashing', instance: host.self.id })
    setTimeout(onCrash, 50)
  })

  app.use(errorHandler)
  return app
}
