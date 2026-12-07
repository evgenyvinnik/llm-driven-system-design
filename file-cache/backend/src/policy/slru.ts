/**
 * Segmented LRU by bytes. New entries enter a probation segment; a second hit
 * promotes them to a protected segment (80% of the budget by default) whose
 * overflow is demoted back to probation. Eviction takes probation's LRU end
 * first. A one-time scan only churns probation, but SLRU still admits every
 * scanned file, so a big enough scan flushes probation and then protected.
 * @module policy/slru
 */
import { LruList } from './lru-list.js'
import type { AdmissionDecision, EvictionPolicy, PolicyOptions } from './types.js'

export class SlruPolicy implements EvictionPolicy {
  readonly name: 'slru' | 'tinylfu' | 'tinylfu-av' = 'slru'
  readonly capacity: number
  protected probation = new LruList()
  protected protectedSeg = new LruList()
  protected readonly protectedCap: number

  constructor(opts: PolicyOptions) {
    this.capacity = opts.capacity
    this.protectedCap = Math.floor(opts.capacity * (opts.protectedFraction ?? 0.8))
  }

  recordAccess(_key: string): void {}

  onHit(key: string): void {
    if (this.protectedSeg.has(key)) {
      this.protectedSeg.touch(key)
      return
    }
    const size = this.probation.sizeOf(key)
    if (size === undefined) return
    this.probation.remove(key)
    this.protectedSeg.pushMru(key, size)
    // Protected overflow goes back to probation's MRU end, not out of the cache.
    while (this.protectedSeg.bytes > this.protectedCap && this.protectedSeg.count > 1) {
      const lru = this.protectedSeg.peekLru()
      if (!lru) break
      this.protectedSeg.remove(lru.key)
      this.probation.pushMru(lru.key, lru.size)
    }
  }

  admit(_key: string, size: number, need: number, evictable: (key: string) => boolean): AdmissionDecision {
    if (size > this.capacity) return { admit: false, victims: [], reason: 'too-large' }
    if (need <= 0) return { admit: true, victims: [], reason: 'fits' }
    const victims = this.victims(need, evictable)
    if (this.bytesOf(victims) < need) return { admit: false, victims: [], reason: 'no-evictable-space' }
    return { admit: true, victims, reason: 'always' }
  }

  insert(key: string, size: number): void {
    this.protectedSeg.remove(key)
    this.probation.pushMru(key, size)
  }

  remove(key: string): void {
    this.probation.remove(key)
    this.protectedSeg.remove(key)
  }

  victims(bytes: number, evictable: (key: string) => boolean): string[] {
    const out: string[] = []
    let freed = 0
    for (const seg of [this.probation, this.protectedSeg]) {
      for (const { key, size } of seg.fromLru()) {
        if (freed >= bytes) return out
        if (!evictable(key)) continue
        out.push(key)
        freed += size
      }
    }
    return out
  }

  demote(key: string): void {
    const size = this.probation.sizeOf(key) ?? this.protectedSeg.sizeOf(key)
    if (size === undefined) return
    this.protectedSeg.remove(key)
    this.probation.pushLru(key, size)
  }

  has(key: string): boolean {
    return this.probation.has(key) || this.protectedSeg.has(key)
  }

  segmentOf(key: string): 'probation' | 'protected' | null {
    if (this.protectedSeg.has(key)) return 'protected'
    if (this.probation.has(key)) return 'probation'
    return null
  }

  frequency(_key: string): number {
    return 0
  }

  protected bytesOf(keys: string[]): number {
    let sum = 0
    for (const k of keys) sum += this.probation.sizeOf(k) ?? this.protectedSeg.sizeOf(k) ?? 0
    return sum
  }
}
