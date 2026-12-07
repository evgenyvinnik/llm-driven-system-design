/**
 * Valkey client. Holds sessions, node membership heartbeats and the ACL
 * change channel. Nothing in it is a source of truth: losing it signs people
 * out and slows ACL propagation to the poll interval.
 * @module shared/redis
 */
import { Redis } from 'ioredis'
import { config } from './config.js'
import { logger, describeError } from './logger.js'

export function createRedis(): Redis {
  const client = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 2,
    commandTimeout: 2000,
    lazyConnect: false,
    enableOfflineQueue: true,
  })
  client.on('error', (err) => logger.debug({ err: describeError(err) }, 'valkey error'))
  return client
}

export const keys = {
  session: (id: string) => `${config.keyPrefix}session:${id}`,
  node: (id: string) => `${config.keyPrefix}node:${id}`,
  nodes: `${config.keyPrefix}nodes`,
  aclChannel: `${config.keyPrefix}acl-changed`,
  loginAttempts: (username: string) => `${config.keyPrefix}login:${username}`,
}
