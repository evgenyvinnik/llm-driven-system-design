/**
 * Game-service instance registry in Valkey. Gateways route by it; game services
 * use it to decide which instance should pick up an orphaned game (rendezvous
 * hashing over live instances, so each game has one preferred writer and adding
 * or losing an instance only moves the games that hashed to it).
 * @module game-service/registry
 */
import { createHash } from 'node:crypto'
import type { Redis } from 'ioredis'
import { keys } from '../shared/redis.js'

export interface InstanceInfo {
  id: string
  url: string
}

export async function heartbeat(redis: Redis, self: InstanceInfo, ttlMs: number): Promise<void> {
  await redis
    .multi()
    .hset(keys.instances, self.id, self.url)
    .set(keys.instanceLive(self.id), '1', 'PX', ttlMs)
    // No TTL worth worrying about: a successor reads this to credit the outage.
    .set(keys.instanceAlive(self.id), String(Date.now()), 'EX', 24 * 3600)
    .exec()
}

export async function deregister(redis: Redis, id: string): Promise<void> {
  await redis.multi().hdel(keys.instances, id).del(keys.instanceLive(id)).exec()
}

export async function liveInstances(redis: Redis): Promise<InstanceInfo[]> {
  const all = await redis.hgetall(keys.instances)
  const ids = Object.keys(all)
  if (ids.length === 0) return []
  const flags = await redis.mget(...ids.map((id) => keys.instanceLive(id)))
  const live: InstanceInfo[] = []
  const dead: string[] = []
  ids.forEach((id, i) => (flags[i] ? live.push({ id, url: all[id] }) : dead.push(id)))
  // Instances dead for a while are pruned lazily; their alive timestamp stays for successors.
  if (dead.length > 20) await redis.hdel(keys.instances, ...dead.slice(0, dead.length - 20))
  return live.sort((a, b) => a.id.localeCompare(b.id))
}

export async function allInstances(redis: Redis): Promise<(InstanceInfo & { live: boolean; lastRenewalMs: number | null })[]> {
  const all = await redis.hgetall(keys.instances)
  const ids = Object.keys(all).sort()
  if (ids.length === 0) return []
  const flags = await redis.mget(...ids.map((id) => keys.instanceLive(id)))
  const alive = await redis.mget(...ids.map((id) => keys.instanceAlive(id)))
  return ids.map((id, i) => ({ id, url: all[id], live: !!flags[i], lastRenewalMs: alive[i] ? Number(alive[i]) : null }))
}

export async function lastRenewal(redis: Redis, instanceId: string | null): Promise<number | null> {
  if (!instanceId) return null
  const v = await redis.get(keys.instanceAlive(instanceId))
  return v ? Number(v) : null
}

/** Rendezvous (highest random weight) hashing: the preferred instance for a game. */
export function preferredInstance(instanceIds: string[], gameId: string): string | null {
  let best: string | null = null
  let bestScore = -1
  for (const id of instanceIds) {
    const score = createHash('sha1').update(`${id}:${gameId}`).digest().readUInt32BE(0)
    if (score > bestScore || (score === bestScore && best !== null && id < best)) {
      best = id
      bestScore = score
    }
  }
  return best
}
