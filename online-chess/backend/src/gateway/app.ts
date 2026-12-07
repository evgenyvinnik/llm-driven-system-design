/**
 * The gateway's HTTP app: the public REST API. The WebSocket endpoint is attached
 * to the same server in index.ts.
 * @module gateway/app
 */
import express from 'express'
import cookieParser from 'cookie-parser'
import { config } from '../shared/config.js'
import { attachUser } from '../shared/auth.js'
import { ah, errorHandler } from '../shared/errors.js'
import { registry } from '../shared/metrics.js'
import { TIME_CONTROLS } from '../game/rules.js'
import { adminRoutes } from './routes/admin.js'
import { authRoutes } from './routes/auth.js'
import { chaosRoutes } from './routes/chaos.js'
import { gameRoutes } from './routes/games.js'
import { seekRoutes } from './routes/seeks.js'
import { userRoutes } from './routes/users.js'
import type { CommandRouter } from './router.js'

export function createGatewayApp(router: CommandRouter, socketCount: () => number = () => 0) {
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '64kb' }))
  app.use(cookieParser())
  app.use((req, res, next) => void attachUser(req, res, next))

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', gateway: config.gatewayName, sockets: socketCount() })
  })
  app.get('/metrics', ah(async (_req, res) => {
    res.set('Content-Type', registry.contentType)
    res.send(await registry.metrics())
  }))

  app.get('/api/v1/time-controls', (_req, res) => {
    res.json({ timeControls: TIME_CONTROLS })
  })
  app.use('/api/v1/auth', authRoutes)
  app.use('/api/v1/games', gameRoutes(router))
  app.use('/api/v1/seeks', seekRoutes(router))
  app.use('/api/v1/users', userRoutes)
  app.use('/api/v1/chaos', chaosRoutes)
  app.use('/api/v1/admin', adminRoutes(router))
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } })
  })

  app.use(errorHandler)
  return app
}
