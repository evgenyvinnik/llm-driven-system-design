/**
 * Ring membership through Valkey heartbeats. Each cache node writes
 * `fc:node:<id>` with a short TTL every second; routers read the set every
 * second. A node that stops heartbeating leaves every router's ring within
 * the TTL; in the meantime routers that hit a refused connection skip it on
 * their own (see api/services/router.ts).
 * @module shared/membership
 */
import type { Redis } from 'ioredis'
import { keys } from './redis.js'
import { logger, describeError } from './logger.js'
import type { RingMember } from '../ring/ring.js'

export interface MemberRecord extends RingMember {
  startedAt: number
  heartbeatAt: number
}

export function startHeartbeat(redis: Redis, member: RingMember, intervalMs: number, ttlMs: number): () => Promise<void> {
  const startedAt = Date.now()
  let stopped = false
  const beat = async () => {
    if (stopped) return
    const record: MemberRecord = { ...member, startedAt, heartbeatAt: Date.now() }
    try {
      await redis.multi().set(keys.node(member.id), JSON.stringify(record), 'PX', ttlMs).sadd(keys.nodes, member.id).exec()
    } catch (err) {
      logger.warn({ err: describeError(err) }, 'heartbeat failed')
    }
  }
  void beat()
  const timer = setInterval(() => void beat(), intervalMs)
  timer.unref()
  return async () => {
    stopped = true
    clearInterval(timer)
    // A graceful leave is immediate; a crash waits for the TTL.
    await redis.multi().del(keys.node(member.id)).srem(keys.nodes, member.id).exec().catch(() => undefined)
  }
}

export async function readMembers(redis: Redis): Promise<MemberRecord[]> {
  const ids = await redis.smembers(keys.nodes)
  if (ids.length === 0) return []
  const values = await redis.mget(ids.map((id) => keys.node(id)))
  const out: MemberRecord[] = []
  values.forEach((v) => {
    if (!v) return
    try {
      out.push(JSON.parse(v) as MemberRecord)
    } catch {
      /* ignore a malformed record */
    }
  })
  return out.sort((a, b) => a.id.localeCompare(b.id))
}
