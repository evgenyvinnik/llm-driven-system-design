/**
 * The API service: sign-in, the routed data path, fleet views, admin. It
 * holds no cache state; run two instances behind any load balancer.
 * @module api/app
 */
import cookieParser from 'cookie-parser'
import express from 'express'
import type { Redis } from 'ioredis'
import client from 'prom-client'
import { errorHandler } from '../shared/errors.js'
import { sessionMiddleware } from './auth.js'
import { adminRoutes } from './routes/admin.js'
import { authRoutes } from './routes/auth.js'
import { fileRoutes } from './routes/files.js'
import { fleetRoutes } from './routes/fleet.js'
import type { RingRouter } from './services/router.js'

export function createApiApp(redis: Redis, router: RingRouter) {
  const registry = new client.Registry()
  client.collectDefaultMetrics({ register: registry })
  const app = express()
  app.disable('x-powered-by')
  app.use(cookieParser())
  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'api', ringNodes: router.ring.size }))
  app.get('/metrics', async (_req, res) => {
    res.setHeader('Content-Type', registry.contentType)
    res.send(await registry.metrics())
  })
  app.use(sessionMiddleware(redis))
  // The data path streams; it must not go through the JSON body parser.
  app.use('/api/v1', fileRoutes(router))
  app.use(express.json({ limit: '256kb' }))
  app.use('/api/v1/auth', authRoutes(redis))
  app.use('/api/v1', fleetRoutes(router))
  app.use('/api/v1', adminRoutes(redis, router))
  app.use(errorHandler)
  return app
}
