import { describe, expect, it } from 'vitest'
import { runSimulation } from './simulator.js'
import { buildTrace, DEFAULT_TRACE } from './trace.js'

describe('trace', () => {
  it('is deterministic and contains one scan', () => {
    const a = buildTrace({ ...DEFAULT_TRACE, requests: 5000 })
    const b = buildTrace({ ...DEFAULT_TRACE, requests: 5000 })
    expect(a.requests.map((r) => r.key)).toEqual(b.requests.map((r) => r.key))
    expect(a.requests.filter((r) => r.scan)).toHaveLength(DEFAULT_TRACE.scanFiles)
  })
})

describe('policy comparison on Zipf + scan', () => {
  const result = runSimulation({ requests: 40_000 })
  const by = Object.fromEntries(result.results.map((r) => [r.policy, r]))

  it('reports both ratios for every policy', () => {
    expect(result.results.map((r) => r.policy)).toEqual(['lru', 'slru', 'tinylfu', 'tinylfu-av'])
    for (const r of result.results) {
      expect(r.requestHitRatio).toBeGreaterThan(0)
      expect(r.byteHitRatio).toBeGreaterThan(0)
      expect(r.timeline.length).toBeGreaterThan(10)
    }
  })

  it('the scan flushes the hot set under LRU but not under TinyLFU', () => {
    expect(by.lru.hotSetRetained).toBeLessThan(0.1)
    expect(by.tinylfu.hotSetRetained).toBe(1)
  })

  it('TinyLFU beats LRU and SLRU on request and byte hit ratio', () => {
    expect(by.tinylfu.requestHitRatio).toBeGreaterThan(by.slru.requestHitRatio)
    expect(by.tinylfu.requestHitRatio).toBeGreaterThan(by.lru.requestHitRatio)
    expect(by.tinylfu.byteHitRatio).toBeGreaterThan(by.lru.byteHitRatio)
    expect(by.tinylfu.byteHitRatio).toBeGreaterThan(by.slru.byteHitRatio)
  })

  it('the aggregate rule trades byte hit ratio for request hit ratio', () => {
    expect(by['tinylfu-av'].requestHitRatio).toBeGreaterThan(by.tinylfu.requestHitRatio)
    expect(by['tinylfu-av'].byteHitRatio).toBeLessThan(by.tinylfu.byteHitRatio)
  })
})
