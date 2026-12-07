/**
 * Host process entry point. The supervisor starts one per simulated host with
 * HOST_ID set; rack and port follow from the id unless overridden.
 */
import { join } from 'node:path'
process.env.SERVICE_NAME ??= `host-${process.env.HOST_ID ?? 'h01'}`
const { config, hostPort, rackOf } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { listenWithRetry } = await import('../shared/http.js')
const { privateKeyFromSeed, publicKeyBase64, publicKeyFromBase64 } = await import('../domain/manifest.js')
const { HostRuntime } = await import('./runtime.js')
const { createHostApp } = await import('./app.js')
const { TrackerLink } = await import('./tracker-client.js')
const { closeRedis } = await import('../shared/cache.js')

const id = process.env.HOST_ID ?? 'h01'
const rack = process.env.HOST_RACK ?? rackOf(id)
const port = Number(process.env.HOST_PORT ?? hostPort(id))
// The pinned release key. Locally it may be derived from the dev seed; in production it is baked into the image.
const pinned = config.signing.publicKey || publicKeyBase64(privateKeyFromSeed(config.signing.seedHex))

const host = new HostRuntime({
  id,
  rack,
  port,
  root: join(config.dataDir, 'hosts', id),
  trustedKeys: { [config.signing.keyId]: publicKeyFromBase64(pinned) },
})
const server = await listenWithRetry(createHostApp(host), port, id)
const link = new TrackerLink(host)
link.start()

// Serving load sample and a periodic state save (counters), once a second.
let ticks = 0
const timer = setInterval(() => {
  host.serving.sample(host.servingInputs())
  if (++ticks % 2 === 0) host.store.saveState()
}, 1000)

logger.info({ id, rack, port, current: host.state.current }, 'host started')

async function shutdown(signal: string) {
  logger.info({ signal }, 'host shutting down')
  clearInterval(timer)
  link.stop()
  host.store.saveState()
  server.close()
  server.closeAllConnections?.()
  await closeRedis()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
