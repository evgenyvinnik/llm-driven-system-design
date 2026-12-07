import { describe, expect, it } from 'vitest'
import { ChaosState } from './chaos.js'

describe('ChaosState', () => {
  it('fires an armed switch exactly N times, then disarms', () => {
    const c = new ChaosState(0, 0)
    c.arm('truncate', 2, null)
    expect([c.take('truncate', 'a'), c.take('truncate', 'b'), c.take('truncate', 'c')]).toEqual([true, true, false])
    expect(c.snapshot().switches.find((s) => s.name === 'truncate')).toMatchObject({ remaining: 0, fired: 2 })
  })

  it('only fires for paths matching the filter', () => {
    const c = new ChaosState(0, 0)
    c.arm('outage', 1, 'tenant-b/')
    expect(c.take('outage', 'tenant-a/x')).toBe(false)
    expect(c.peek('outage', 'tenant-b/y')).toBe(true)
    expect(c.take('outage', 'tenant-b/y')).toBe(true)
    expect(c.take('outage', 'tenant-b/y')).toBe(false)
  })

  it('disarmAll clears every switch', () => {
    const c = new ChaosState(0, 0)
    c.arm('error500', 5, null)
    c.arm('etagChange', 1, 'x')
    c.disarmAll()
    expect(c.snapshot().switches.every((s) => s.remaining === 0 && s.pathFilter === null)).toBe(true)
  })
})
