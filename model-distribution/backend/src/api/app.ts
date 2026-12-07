/**
 * API service: the release engineer's REST API. Stateless apart from Valkey
 * sessions, so a second instance (dev:server1) can sit behind a load balancer.
 * It never talks to the tracker: live views come from the tracker's snapshots
 * in Valkey, intent goes to PostgreSQL, and chaos goes to the supervisor.
 */
import cookieParser from 'cookie-parser'
import express from 'express'
import { pinoHttp } from 'pino-http'
import { attachUser } from '../shared/auth.js'
import { getRedis } from '../shared/cache.js'
import { pool } from '../shared/db.js'
import { asyncHandler, errorHandler, HttpError } from '../shared/errors.js'
import { logger } from '../shared/logger.js'
import { httpMetrics, metricsHandler } from '../shared/metrics.js'
import { authRouter } from './routes/auth.js'
import { chaosRouter } from './routes/chaos.js'
import { distributionsRouter } from './routes/distributions.js'
import { estimatorRouter } from './routes/estimator.js'
import { experimentsRouter } from './routes/experiments.js'
import { hostsRouter } from './routes/hosts.js'
import { overviewRouter } from './routes/overview.js'
import { releasesRouter } from './routes/releases.js'
import { rolloutsRouter } from './routes/rollouts.js'

const QUIET = ['/health', '/metrics', '/api/v1/distributions/', '/api/v1/hosts', '/api/v1/overview', '/api/v1/events', '/api/v1/rollouts/']

export function createApp() {
  const app = express()
  app.disable('x-powered-by')
  app.set('trust proxy', 'loopback')
  app.use(
    pinoHttp({
      logger,
      serializers: { req: (req) => ({ id: req.id, method: req.method, url: req.url }), res: (res) => ({ statusCode: res.statusCode }) },
      autoLogging: { ignore: (req) => req.method === 'GET' && QUIET.some((p) => req.url?.startsWith(p)) },
    }),
  )
  app.use(httpMetrics)
  app.use(express.json({ limit: '256kb' }))
  app.use(cookieParser())
  app.use(asyncHandler(attachUser))

  app.get('/health', (_req, res) => res.json({ status: 'ok' }))
  app.get(
    '/ready',
    asyncHandler(async (_req, res) => {
      await Promise.all([pool.query('SELECT 1'), getRedis().ping()])
      res.json({ status: 'ready' })
    }),
  )
  app.get('/metrics', metricsHandler)

  app.use('/api/v1/auth', authRouter)
  app.use('/api/v1/releases', releasesRouter)
  app.use('/api/v1/distributions', distributionsRouter)
  app.use('/api/v1/experiments', experimentsRouter)
  app.use('/api/v1/chaos', chaosRouter)
  app.use('/api/v1/rollouts', rolloutsRouter)
  app.use('/api/v1', hostsRouter)
  app.use('/api/v1', estimatorRouter)
  app.use('/api/v1', overviewRouter)

  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'Route not found')))
  app.use(errorHandler)
  return app
}
