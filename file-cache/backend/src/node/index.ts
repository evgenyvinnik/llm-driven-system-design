/**
 * Cache node entry point: recover the index, load the ACL, start serving,
 * then join the ring (heartbeats). Leaving is the reverse.
 * @module node/index
 */
import { config } from '../shared/config.js'
import { describeError, logger } from '../shared/logger.js'
import { startHeartbeat } from '../shared/membership.js'
import { createRedis } from '../shared/redis.js'
import { pool } from '../shared/db.js'
import { PgAclProvider } from './acl-pg.js'
import { createNodeApp } from './app.js'
import { CacheNode } from './cache-node.js'
import { createNodeMetrics } from './metrics.js'
import { OriginClient } from './origin-client.js'

async function main() {
  const c = config.node
  const redis = createRedis()
  const subscriber = createRedis()
  const acl = new PgAclProvider(subscriber, c.aclPollMs)
  const node = new CacheNode({
    id: c.id,
    dataDir: c.dataDir,
    budgetBytes: c.budgetBytes,
    highWatermark: c.highWatermark,
    lowWatermark: c.lowWatermark,
    policy: c.policy,
    maxObjectFraction: c.maxObjectFraction,
    originConcurrency: c.originConcurrency,
    origin: new OriginClient({ baseUrl: config.origin.url, token: config.internalToken, timeoutMs: c.originTimeoutMs, idleMs: c.originIdleMs }),
    acl,
  })
  await node.start()
  await acl.start()
  const server = createNodeApp(node, { metrics: createNodeMetrics(node) }).listen(c.port)
  server.on('error', (err) => {
    logger.error({ err: describeError(err), port: c.port }, 'node failed to listen')
    process.exit(1)
  })
  await new Promise<void>((r) => server.once('listening', () => r()))
  const leave = startHeartbeat(redis, { id: c.id, url: c.url }, c.heartbeatMs, c.heartbeatTtlMs)
  logger.info({ node: c.id, port: c.port, dataDir: c.dataDir, budgetMb: c.budgetBytes >> 20, policy: c.policy }, 'cache node serving')

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    await leave()
    server.close()
    await node.stop()
    await pool.end().catch(() => undefined)
    redis.disconnect()
    subscriber.disconnect()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

main().catch((err) => {
  logger.error({ err: describeError(err) }, 'cache node failed to start')
  process.exit(1)
})
