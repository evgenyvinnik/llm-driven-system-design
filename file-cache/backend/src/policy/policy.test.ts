import { describe, expect, it } from 'vitest'
import { createPolicy, pathOfKey } from './index.js'
import { FrequencySketch } from './sketch.js'
import { TinyLfuPolicy } from './tinylfu.js'

const MB = 1024 * 1024
const all = () => true

/** Minimal driver: the same loop the simulator and the node use. */
function drive(name: 'lru' | 'slru' | 'tinylfu' | 'tinylfu-av', capacity: number) {
  const policy = createPolicy(name, { capacity, maxObjectFraction: 1 })
  const resident = new Map<string, number>()
  let used = 0
  return {
    policy,
    resident,
    access(key: string, size: number): boolean {
      policy.recordAccess(key)
      if (resident.has(key)) {
        policy.onHit(key)
        return true
      }
      const d = policy.admit(key, size, used + size - capacity, all)
      if (d.admit) {
        for (const v of d.victims) {
          used -= resident.get(v)!
          resident.delete(v)
          policy.remove(v)
        }
        resident.set(key, size)
        used += size
        policy.insert(key, size)
      }
      return false
    },
  }
}

describe('LRU', () => {
  it('evicts the least recently used bytes first', () => {
    const d = drive('lru', 3 * MB)
    d.access('a', MB)
    d.access('b', MB)
    d.access('c', MB)
    d.access('a', MB) // a is now most recent
    d.access('d', MB)
    expect([...d.resident.keys()].sort()).toEqual(['a', 'c', 'd'])
  })

  it('lets one scan flush the whole hot set', () => {
    const d = drive('lru', 10 * MB)
    for (let r = 0; r < 5; r++) for (let i = 0; i < 100; i++) d.access(`hot${i}`, 50 * 1024)
    d.access('huge', 9 * MB)
    const kept = [...d.resident.keys()].filter((k) => k.startsWith('hot')).length
    expect(kept).toBeLessThan(30)
  })
})

describe('SLRU', () => {
  it('promotes on the second hit and evicts probation first', () => {
    const d = drive('slru', 4 * MB)
    d.access('a', MB)
    d.access('a', MB) // protected
    d.access('b', MB)
    d.access('c', MB)
    d.access('d', MB)
    d.access('e', MB) // must evict from probation (b), not a
    expect(d.policy.segmentOf('a')).toBe('protected')
    expect(d.resident.has('a')).toBe(true)
    expect(d.resident.has('b')).toBe(false)
  })

  it('demote puts a key first in line', () => {
    const p = createPolicy('slru', { capacity: 10 * MB })
    p.insert('x', MB)
    p.insert('y', MB)
    p.demote('y')
    expect(p.victims(1, all)).toEqual(['y'])
  })
})

describe('size-aware TinyLFU', () => {
  it('rejects a huge one-off file that would displace a hot small set', () => {
    const d = drive('tinylfu', 10 * MB)
    for (let r = 0; r < 6; r++) for (let i = 0; i < 150; i++) d.access(`hot${i}`, 60 * 1024)
    const before = [...d.resident.keys()].length
    d.access('huge', 6 * MB)
    expect(d.resident.has('huge')).toBe(false)
    expect([...d.resident.keys()].length).toBe(before)
    const decision = d.policy.admit('huge2', 6 * MB, 6 * MB, all)
    expect(decision.admit).toBe(false)
    expect(decision.reason).toBe('colder-than-victims')
  })

  it('admits a popular large file over cold small victims', () => {
    const d = drive('tinylfu', 10 * MB)
    for (let i = 0; i < 150; i++) d.access(`cold${i}`, 60 * 1024) // read once each
    for (let r = 0; r < 4; r++) d.access('popular', 4 * MB)
    expect(d.resident.has('popular')).toBe(true)
  })

  it('never admits files above the max object fraction', () => {
    const p = new TinyLfuPolicy({ capacity: 10 * MB, maxObjectFraction: 0.5 })
    for (let i = 0; i < 10; i++) p.recordAccess('big')
    expect(p.admit('big', 6 * MB, 0, all)).toMatchObject({ admit: false, reason: 'too-large' })
  })

  it('aggregate rule is stricter than each-victim', () => {
    const each = new TinyLfuPolicy({ capacity: 10 * MB })
    const agg = new TinyLfuPolicy({ capacity: 10 * MB, rule: 'aggregate' })
    for (const p of [each, agg]) {
      for (let i = 0; i < 10; i++) {
        p.insert(`s${i}`, MB)
        p.recordAccess(`s${i}`)
      }
      for (let r = 0; r < 3; r++) p.recordAccess('big')
    }
    expect(each.admit('big', 3 * MB, 3 * MB, all).admit).toBe(true)
    expect(agg.admit('big', 3 * MB, 3 * MB, all).admit).toBe(false)
    expect(agg.name).toBe('tinylfu-av')
  })

  it('counts frequency per path, across versions', () => {
    const p = new TinyLfuPolicy({ capacity: 10 * MB, freqKey: pathOfKey })
    for (let i = 0; i < 5; i++) p.recordAccess('ns/a.bin')
    expect(p.frequency('ns/a.bin@etag2')).toBe(5)
  })
})

describe('FrequencySketch', () => {
  it('estimates counts and saturates at 15', () => {
    const s = new FrequencySketch(1024)
    for (let i = 0; i < 7; i++) s.increment('a')
    for (let i = 0; i < 40; i++) s.increment('b')
    expect(s.estimate('a')).toBe(7)
    expect(s.estimate('b')).toBe(15)
    expect(s.estimate('never')).toBe(0)
  })

  it('halves every counter after the sample window (aging)', () => {
    const s = new FrequencySketch(64, 1)
    for (let i = 0; i < 8; i++) s.increment('x')
    for (let i = 0; i < 200 && s.resets === 0; i++) s.increment(`noise${i}`)
    expect(s.resets).toBeGreaterThan(0)
    expect(s.estimate('x')).toBeLessThanOrEqual(4)
  })
})
