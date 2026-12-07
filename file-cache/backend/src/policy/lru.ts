/**
 * Plain LRU by bytes: admit everything that fits in the budget, evict the
 * least recently used until there is room. The baseline the other policies
 * are measured against, and what a one-time scan destroys.
 * @module policy/lru
 */
import { LruList } from './lru-list.js'
import type { AdmissionDecision, EvictionPolicy, PolicyOptions } from './types.js'

export class LruPolicy implements EvictionPolicy {
  readonly name = 'lru' as const
  readonly capacity: number
  private list = new LruList()

  constructor(opts: PolicyOptions) {
    this.capacity = opts.capacity
  }

  recordAccess(): void {}

  onHit(key: string): void {
    this.list.touch(key)
  }

  admit(_key: string, size: number, need: number, evictable: (key: string) => boolean): AdmissionDecision {
    if (size > this.capacity) return { admit: false, victims: [], reason: 'too-large' }
    if (need <= 0) return { admit: true, victims: [], reason: 'fits' }
    const victims = this.victims(need, evictable)
    const freed = victims.reduce((sum, k) => sum + (this.list.sizeOf(k) ?? 0), 0)
    if (freed < need) return { admit: false, victims: [], reason: 'no-evictable-space' }
    return { admit: true, victims, reason: 'always' }
  }

  insert(key: string, size: number): void {
    this.list.pushMru(key, size)
  }

  remove(key: string): void {
    this.list.remove(key)
  }

  victims(bytes: number, evictable: (key: string) => boolean): string[] {
    const out: string[] = []
    let freed = 0
    for (const { key, size } of this.list.fromLru()) {
      if (freed >= bytes) break
      if (!evictable(key)) continue
      out.push(key)
      freed += size
    }
    return out
  }

  demote(key: string): void {
    const size = this.list.sizeOf(key)
    if (size !== undefined) this.list.pushLru(key, size)
  }

  has(key: string): boolean {
    return this.list.has(key)
  }

  segmentOf(key: string): 'lru' | null {
    return this.list.has(key) ? 'lru' : null
  }

  frequency(): number {
    return 0
  }
}
