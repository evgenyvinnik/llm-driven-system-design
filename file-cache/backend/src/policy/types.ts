/**
 * The contract between the cache's byte accounting and an eviction policy.
 * The node (and the trace simulator) own sizes, refcounts and files; a policy
 * owns only order and the admission decision. The same classes run in both,
 * so the simulator measures the code that serves traffic.
 * @module policy/types
 */
export type PolicyName = 'lru' | 'slru' | 'tinylfu' | 'tinylfu-av'

export type AdmissionReason = 'fits' | 'victims-colder' | 'always' | 'too-large' | 'colder-than-victims' | 'no-evictable-space'

export interface AdmissionDecision {
  admit: boolean
  /** Keys to evict, in order, if admitted. */
  victims: string[]
  reason: AdmissionReason
  candidateFrequency?: number
  victimFrequency?: number
}

export interface EvictionPolicy {
  readonly name: PolicyName
  readonly capacity: number
  /** Every request for a key, hit or miss (feeds the frequency sketch). */
  recordAccess(key: string): void
  /** A resident key was read. */
  onHit(key: string): void
  /**
   * May `key` (size bytes) enter when `need` bytes must first be freed?
   * `evictable` filters out pinned or already-evicted entries.
   */
  admit(key: string, size: number, need: number, evictable: (key: string) => boolean): AdmissionDecision
  insert(key: string, size: number): void
  remove(key: string): void
  /** Victims, most evictable first, whose sizes add up to at least `bytes`. */
  victims(bytes: number, evictable: (key: string) => boolean): string[]
  /** Put a key first in line for eviction (a superseded version). */
  demote(key: string): void
  has(key: string): boolean
  segmentOf(key: string): 'probation' | 'protected' | 'lru' | null
  frequency(key: string): number
}

export interface PolicyOptions {
  capacity: number
  /** Frequency is counted per path, so a new version of a hot file inherits its popularity. */
  freqKey?: (key: string) => string
  /** Files above this fraction of capacity are never admitted. */
  maxObjectFraction?: number
  /** Share of capacity for the protected segment (SLRU and TinyLFU). */
  protectedFraction?: number
}
