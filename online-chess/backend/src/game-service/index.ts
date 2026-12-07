/**
 * Game-service entry point. Holds games: leases, the per-game writers, clocks,
 * house bots, and a matchmaking sweep. Run two (or more) of these.
 * @module game-service/index
 */
import { config } from '../shared/config.js'
import { logger } from '../shared/logger.js'
import { publisher, redis } from '../shared/redis.js'
import { pool } from '../shared/db.js'
import { pairAll } from '../matchmaking/store.js'
import { createGameServiceApp } from './app.js'
import { GameHost } from './host.js'
import { ValkeyLeaseStore } from './lease.js'
import { deregister, heartbeat } from './registry.js'

process.env.SERVICE_NAME ||= config.instanceName
const self = { id: `${config.instanceName}-${process.pid}`, url: config.selfUrl }
const host = new GameHost(self, redis(), publisher(), new ValkeyLeaseStore(redis()))
const app = createGameServiceApp(host)

const server = app.listen(config.port, async () => {
  await heartbeat(redis(), self, config.lease.ttlMs)
  host.start([
    {
      name: 'matchmaking',
      every: config.matchmaking.sweepMs,
      run: async () => {
        for (const gameId of await pairAll()) void host.writerFor(gameId)
      },
    },
  ])
  logger.info({ instance: self.id, port: config.port }, 'game service listening')
})
server.on('error', (err) => {
  logger.fatal({ err }, 'game service failed to start')
  process.exit(1)
})

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down: releasing leases')
  await host.shutdown().catch(() => undefined)
  await deregister(redis(), self.id).catch(() => undefined)
  server.close()
  await pool.end().catch(() => undefined)
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
