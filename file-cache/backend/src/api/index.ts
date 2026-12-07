/**
 * API entry point.
 * @module api/index
 */
import { config } from '../shared/config.js'
import { describeError, logger } from '../shared/logger.js'
import { createRedis } from '../shared/redis.js'
import { createApiApp } from './app.js'
import { RingRouter } from './services/router.js'

const redis = createRedis()
const router = new RingRouter(redis)
router.start()
const server = createApiApp(redis, router).listen(config.apiPort, () => logger.info({ port: config.apiPort }, 'api listening'))
server.on('error', (err) => {
  logger.error({ err: describeError(err), port: config.apiPort }, 'api failed to listen')
  process.exit(1)
})
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.close(() => process.exit(0)))
