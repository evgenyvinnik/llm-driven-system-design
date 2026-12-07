/**
 * Origin entry point. The only process that holds the release signing key.
 * Its rate and outage mode are mirrored to Valkey so the tracker can show the
 * origin link's capacity next to its usage.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
process.env.SERVICE_NAME ??= 'origin'
const { config, MiB } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { getRedis, closeRedis } = await import('../shared/cache.js')
const { listenWithRetry } = await import('../shared/http.js')
const { privateKeyFromSeed } = await import('../domain/manifest.js')
const { TokenBucket } = await import('../domain/token-bucket.js')
const { ReleaseStore } = await import('./release-store.js')
const { createOriginApp } = await import('./app.js')
type OriginState = import('./app.js').OriginState

const root = join(config.dataDir, 'origin')
const store = new ReleaseStore(root, privateKeyFromSeed(config.signing.seedHex), config.signing.keyId)
const statsPath = join(root, 'stats.json')
const saved = existsSync(statsPath) ? (JSON.parse(readFileSync(statsPath, 'utf8')) as Partial<OriginState>) : {}
const state: OriginState = {
  rateMiBps: saved.rateMiBps ?? config.net.originMiBps,
  outage: 'ok',
  errorRate: 0,
  totalBytes: saved.totalBytes ?? 0,
  requests: saved.requests ?? 0,
  failures: saved.failures ?? 0,
  byDistribution: saved.byDistribution ?? {},
}
const bucket = new TokenBucket(state.rateMiBps * MiB)

function publish() {
  void getRedis()
    .set(`${config.keyPrefix}origin:state`, JSON.stringify({ rateMiBps: state.rateMiBps, outage: state.outage, errorRate: state.errorRate }))
    .catch(() => undefined)
}
publish()

const server = await listenWithRetry(createOriginApp(store, bucket, state, publish), config.originPort, 'origin')
const timer = setInterval(() => {
  writeFileSync(statsPath, JSON.stringify(state))
  publish()
}, 2000)

async function shutdown(signal: string) {
  logger.info({ signal }, 'origin shutting down')
  clearInterval(timer)
  writeFileSync(statsPath, JSON.stringify(state))
  server.close()
  server.closeAllConnections?.()
  await closeRedis()
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
