/**
 * Origin proxy entry point.
 * @module origin/index
 */
import { config } from '../shared/config.js'
import { describeError, logger } from '../shared/logger.js'
import { ensureBucket } from './blobstore.js'
import { createOriginApp } from './app.js'
import { ChaosState } from './chaos.js'

const chaos = new ChaosState(config.origin.latencyMs, config.origin.bandwidthBps)
ensureBucket().catch((err) => logger.warn({ err: describeError(err) }, 'bucket check failed (MinIO down?)'))
const server = createOriginApp(chaos).listen(config.origin.port, () =>
  logger.info({ port: config.origin.port, latencyMs: chaos.latencyMs, bandwidthBps: chaos.bandwidthBps }, 'origin proxy listening'),
)
server.on('error', (err) => {
  logger.error({ err: describeError(err) }, 'origin proxy failed to listen')
  process.exit(1)
})
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => server.close(() => process.exit(0)))
