/**
 * Valkey clients and the key/channel names. Valkey holds sessions, writer leases,
 * the instance registry, spectator counts, chaos settings and the pub/sub fan-out.
 * None of it is the record of a game: losing Valkey pauses play until leases are
 * re-acquired, and no move is lost.
 * @module shared/redis
 */
import { Redis } from 'ioredis'
import { config } from './config.js'
import { logger } from './logger.js'

function client(name: string): Redis {
  const c = new Redis(config.redisUrl, { maxRetriesPerRequest: 2, enableOfflineQueue: true, lazyConnect: false })
  c.on('error', (err) => logger.warn({ err: err.message, name }, 'valkey connection error'))
  return c
}

let main: Redis | null = null
let pub: Redis | null = null

/** Commands and publishing. */
export function redis(): Redis {
  if (!main) main = client('main')
  return main
}

/** Publishing gets its own connection so a slow command never delays an event. */
export function publisher(): Redis {
  if (!pub) pub = client('pub')
  return pub
}

/** Subscribers need a dedicated connection (a subscribed connection can't run commands). */
export function newSubscriber(): Redis {
  return client('sub')
}

const p = config.keyPrefix
export const keys = {
  session: (id: string) => `${p}session:${id}`,
  loginAttempts: (username: string) => `${p}login:${username}`,
  /** Writer lease for one game: value `${instanceId}|${nonce}`. */
  lease: (gameId: string) => `${p}lease:game:${gameId}`,
  /** Registry of game-service instances: hash instanceId → url. */
  instances: `${p}gs:instances`,
  /** Present while the instance renews (TTL = lease ttl). */
  instanceLive: (instanceId: string) => `${p}gs:live:${instanceId}`,
  /** Wall-clock ms of the instance's last renewal; read by a successor to credit the outage. */
  instanceAlive: (instanceId: string) => `${p}gs:alive:${instanceId}`,
  /** Spectator counts: hash gatewayName → `${count}:${updatedAtMs}`. */
  spectators: (gameId: string) => `${p}spectators:${gameId}`,
  chaosLatency: (userId: string) => `${p}chaos:latency:${userId}`,
  gatewayLive: (name: string) => `${p}gw:live:${name}`,
}

export const channels = {
  game: (gameId: string) => `${p}game:${gameId}`,
  /** Gateway-wide control messages (chaos socket drops). */
  control: `${p}control`,
}

export async function closeRedis(): Promise<void> {
  await Promise.all([main?.quit().catch(() => undefined), pub?.quit().catch(() => undefined)])
  main = null
  pub = null
}
