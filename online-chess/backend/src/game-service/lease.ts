/**
 * Writer leases. A game has at most one writer: the game-service instance that
 * holds its lease in Valkey. The lease decides who *should* write; the fencing
 * token in PostgreSQL (games.writer_token) decides whose writes are *accepted*.
 * A writer that was paused past its lease (GC, SIGSTOP, laptop sleep) may still
 * believe it owns the game, and its next write is refused by the token check.
 *
 * The holder string is `${instanceId}|${nonce}`, so a renewal or release only
 * succeeds for the exact acquisition that created the lease.
 * @module game-service/lease
 */
import type { Redis } from 'ioredis'
import { keys } from '../shared/redis.js'

export interface LeaseStore {
  /** SET NX PX: true if this holder now owns the lease. */
  acquire(gameId: string, holder: string, ttlMs: number): Promise<boolean>
  /** Extends the lease only if `holder` still owns it. One result per entry. */
  renewMany(entries: { gameId: string; holder: string }[], ttlMs: number): Promise<boolean[]>
  /** Deletes the lease only if `holder` still owns it. */
  release(gameId: string, holder: string): Promise<boolean>
  holder(gameId: string): Promise<string | null>
  holders(gameIds: string[]): Promise<(string | null)[]>
}

export function instanceOf(holder: string | null | undefined): string | null {
  return holder ? holder.split('|')[0] : null
}

const RENEW = `
local out = {}
for i, k in ipairs(KEYS) do
  if redis.call('GET', k) == ARGV[i] then
    redis.call('PEXPIRE', k, ARGV[#ARGV])
    out[i] = 1
  else
    out[i] = 0
  end
end
return out`

const RELEASE = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`

export class ValkeyLeaseStore implements LeaseStore {
  constructor(private readonly redis: Redis) {}

  async acquire(gameId: string, holder: string, ttlMs: number): Promise<boolean> {
    return (await this.redis.set(keys.lease(gameId), holder, 'PX', ttlMs, 'NX')) === 'OK'
  }

  async renewMany(entries: { gameId: string; holder: string }[], ttlMs: number): Promise<boolean[]> {
    if (entries.length === 0) return []
    const out: boolean[] = []
    // Batches keep one script call bounded.
    for (let i = 0; i < entries.length; i += 200) {
      const batch = entries.slice(i, i + 200)
      const res = (await this.redis.eval(
        RENEW,
        batch.length,
        ...batch.map((e) => keys.lease(e.gameId)),
        ...batch.map((e) => e.holder),
        String(ttlMs),
      )) as number[]
      out.push(...res.map((r) => r === 1))
    }
    return out
  }

  async release(gameId: string, holder: string): Promise<boolean> {
    return ((await this.redis.eval(RELEASE, 1, keys.lease(gameId), holder)) as number) === 1
  }

  async holder(gameId: string): Promise<string | null> {
    return this.redis.get(keys.lease(gameId))
  }

  async holders(gameIds: string[]): Promise<(string | null)[]> {
    if (gameIds.length === 0) return []
    return this.redis.mget(...gameIds.map((id) => keys.lease(id)))
  }
}

/** Same semantics in memory, with an injectable clock: used by unit tests. */
export class MemoryLeaseStore implements LeaseStore {
  private readonly map = new Map<string, { holder: string; expiresAt: number }>()
  constructor(private readonly now: () => number = Date.now) {}

  private live(gameId: string) {
    const e = this.map.get(gameId)
    if (e && e.expiresAt <= this.now()) {
      this.map.delete(gameId)
      return undefined
    }
    return e
  }

  async acquire(gameId: string, holder: string, ttlMs: number): Promise<boolean> {
    if (this.live(gameId)) return false
    this.map.set(gameId, { holder, expiresAt: this.now() + ttlMs })
    return true
  }

  async renewMany(entries: { gameId: string; holder: string }[], ttlMs: number): Promise<boolean[]> {
    return entries.map(({ gameId, holder }) => {
      const e = this.live(gameId)
      if (!e || e.holder !== holder) return false
      e.expiresAt = this.now() + ttlMs
      return true
    })
  }

  async release(gameId: string, holder: string): Promise<boolean> {
    const e = this.live(gameId)
    if (!e || e.holder !== holder) return false
    this.map.delete(gameId)
    return true
  }

  async holder(gameId: string): Promise<string | null> {
    return this.live(gameId)?.holder ?? null
  }

  async holders(gameIds: string[]): Promise<(string | null)[]> {
    return Promise.all(gameIds.map((id) => this.holder(id)))
  }
}
