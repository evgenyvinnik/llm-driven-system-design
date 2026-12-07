/**
 * API service entry point (default port 3000; dev:server1 runs a second on 3001).
 */
process.env.SERVICE_NAME ??= 'api'
const { config } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { pool } = await import('../shared/db.js')
const { closeRedis } = await import('../shared/cache.js')
const { listenWithRetry } = await import('../shared/http.js')
const { createApp } = await import('./app.js')

const server = await listenWithRetry(createApp(), config.apiPort, 'api')
logger.info({ instance: config.instanceId }, 'api ready')

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down')
  server.close()
  server.closeAllConnections?.()
  await Promise.allSettled([pool.end(), closeRedis()])
  process.exit(0)
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
