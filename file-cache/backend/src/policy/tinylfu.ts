/**
 * Size-aware TinyLFU admission on top of segmented LRU (the chosen policy).
 *
 * Every request, hit or miss, increments a frequency sketch keyed by path.
 * When a new file needs room, the policy lines up the victims SLRU would
 * evict (probation first) until they cover the file's size, and compares
 * frequencies:
 *
 * - `each-victim` (default, policy name `tinylfu`): admit only if the file is
 *   more popular than every victim. A 2 GB file read once has frequency 1, so
 *   it can't displace anything that was read twice; it streams through and is
 *   not kept. A popular large file can still displace cold small ones.
 * - `aggregate` (policy name `tinylfu-av`): admit only if the file is more
 *   popular than all victims combined. Stronger protection for small files,
 *   higher request hit ratio, but popular large files rarely get in, so the
 *   byte hit ratio drops below plain LRU. The simulator shows both.
 *
 * Files over `maxObjectFraction` of the budget are never admitted.
 * @module policy/tinylfu
 */
import { FrequencySketch } from './sketch.js'
import { SlruPolicy } from './slru.js'
import type { AdmissionDecision, PolicyOptions } from './types.js'

export type AdmissionRule = 'each-victim' | 'aggregate'

export class TinyLfuPolicy extends SlruPolicy {
  override readonly name: 'tinylfu' | 'tinylfu-av'
  readonly rule: AdmissionRule
  readonly sketch: FrequencySketch
  private readonly freqKey: (key: string) => string
  private readonly maxObjectBytes: number

  constructor(opts: PolicyOptions & { expectedItems?: number; rule?: AdmissionRule }) {
    super(opts)
    this.rule = opts.rule ?? 'each-victim'
    this.name = this.rule === 'aggregate' ? 'tinylfu-av' : 'tinylfu'
    this.sketch = new FrequencySketch(opts.expectedItems ?? 4096)
    this.freqKey = opts.freqKey ?? ((k) => k)
    this.maxObjectBytes = Math.floor(opts.capacity * (opts.maxObjectFraction ?? 0.5))
  }

  override recordAccess(key: string): void {
    this.sketch.increment(this.freqKey(key))
  }

  override frequency(key: string): number {
    return this.sketch.estimate(this.freqKey(key))
  }

  override admit(key: string, size: number, need: number, evictable: (key: string) => boolean): AdmissionDecision {
    if (size > this.maxObjectBytes) return { admit: false, victims: [], reason: 'too-large' }
    const candidateFrequency = this.frequency(key)
    if (need <= 0) return { admit: true, victims: [], reason: 'fits', candidateFrequency }
    const victims = this.victims(need, evictable)
    if (this.bytesOf(victims) < need) return { admit: false, victims: [], reason: 'no-evictable-space', candidateFrequency }
    let victimFrequency = 0
    for (const v of victims) {
      const f = this.frequency(v)
      victimFrequency = this.rule === 'aggregate' ? victimFrequency + f : Math.max(victimFrequency, f)
    }
    if (candidateFrequency > victimFrequency) return { admit: true, victims, reason: 'victims-colder', candidateFrequency, victimFrequency }
    return { admit: false, victims: [], reason: 'colder-than-victims', candidateFrequency, victimFrequency }
  }
}
