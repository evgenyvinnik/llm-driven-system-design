/**
 * Valkey client, key names, and the shared rack-link token bucket.
 *
 * Valkey holds only soft state: sessions, the tracker's live snapshots (so two
 * API instances serve the same view and the UI keeps a stale view while the
 * tracker restarts), and the rack uplink/downlink reservations that make the
 * simulated core link a resource shared across host processes.
 * @module shared/cache
 */
import { Redis } from 'ioredis'
import { config } from './config.js'
import { logger } from './logger.js'

export function createRedisConnection(name: string): Redis {
  const client = new Redis(config.redisUrl, { connectionName: name, maxRetriesPerRequest: 2, lazyConnect: false })
  client.on('error', (err) => logger.warn({ err: err.message, name }, 'redis connection error'))
  return client
}

let shared: Redis | null = null

/** Lazily created, so processes that never touch Valkey (tests, the supervisor) never connect. */
export function getRedis(): Redis {
  shared ??= createRedisConnection(process.env.SERVICE_NAME || 'shared')
  return shared
}

export async function closeRedis(): Promise<void> {
  if (shared) await shared.quit().catch(() => undefined)
  shared = null
}

const p = config.keyPrefix

/** Every key name in one place, so the data model is readable. */
export const keys = {
  session: (id: string) => `${p}session:${id}`,
  rate: (bucket: string) => `${p}rate:${bucket}`,
  live: (distributionId: string) => `${p}live:${distributionId}`,
  liveLatest: `${p}live:latest`,
  fleet: `${p}fleet`,
  link: (rack: string, direction: 'up' | 'down') => `${p}link:${rack}:${direction}`,
  linkRate: `${p}link:rate`,
}

/**
 * GCRA reservation on a shared link. Returns how long the caller must wait
 * before its bytes count as sent. Slots are back-to-back across every process
 * that reserves on the same key, and the clock is Valkey's, so hosts with
 * different clocks still share one link fairly.
 */
const RESERVE_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local tat = tonumber(redis.call('GET', KEYS[1]) or '0')
local start = math.max(now, tat)
local finish = math.floor(start + tonumber(ARGV[1]) * 1000 / tonumber(ARGV[2]))
redis.call('SET', KEYS[1], tostring(finish), 'PX', 120000)
return finish - now
`

export async function reserveLink(key: string, bytes: number, rateBps: number): Promise<number> {
  const wait = (await getRedis().eval(RESERVE_LUA, 1, key, String(bytes), String(Math.max(1024, rateBps)))) as number
  return Math.max(0, Number(wait))
}

/** The rack link rate is adjustable at runtime; hosts read it from here. */
export async function getLinkRateBps(fallbackMiBps: number): Promise<number> {
  const raw = await getRedis().get(keys.linkRate).catch(() => null)
  const mibps = raw ? Number.parseFloat(raw) : fallbackMiBps
  return (Number.isFinite(mibps) && mibps > 0 ? mibps : fallbackMiBps) * 1024 * 1024
}
