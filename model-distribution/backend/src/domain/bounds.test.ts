import { describe, expect, it } from 'vitest'
import { computeBounds, formatDuration, gbitps, PRODUCTION_EXAMPLE } from './bounds.js'

describe('bandwidth lower bounds', () => {
  it('reproduces the production arithmetic: 4.6 days from the origin, 400 s single copy', () => {
    const b = computeBounds(PRODUCTION_EXAMPLE)
    expect(b.originOnlySeconds).toBe(400_000)
    expect(b.originOnlySeconds / 86_400).toBeCloseTo(4.63, 2)
    expect(b.singleCopySeconds).toBe(400)
    expect(b.peerLowerBoundSeconds).toBe(400)
    expect(b.pipelineSeconds).toBeLessThan(1)
    expect(formatDuration(b.originOnlySeconds)).toBe('4.63 days')
  })

  it('local fleet: 64 MiB, 16 hosts, 4 MiB/s links', () => {
    const MiB = 1024 * 1024
    const b = computeBounds({ fileBytes: 64 * MiB, hosts: 16, originBps: 4 * MiB, hostDownBps: 4 * MiB, hostUpBps: 4 * MiB, rackLinkBps: 6 * MiB, chunkBytes: MiB / 2 })
    expect(b.originOnlySeconds).toBe(256)
    expect(b.singleCopySeconds).toBe(16)
    expect(b.aggregateUploadSeconds).toBeCloseTo((16 * 64) / (4 + 16 * 4), 6)
    expect(b.rackLinkSeconds).toBeCloseTo(64 / 6, 6)
    expect(b.peerLowerBoundSeconds).toBe(16)
    expect(b.speedup).toBe(16)
  })

  it('a halved distribution cap makes host download the binding term', () => {
    const b = computeBounds({ ...PRODUCTION_EXAMPLE, hostDownBps: gbitps(5), hostUpBps: gbitps(5) })
    expect(b.binding).toBe('hostDownload')
    expect(b.peerLowerBoundSeconds).toBe(800)
  })

  it('a thin rack link binds when it is the narrowest pipe into a rack', () => {
    const b = computeBounds({ ...PRODUCTION_EXAMPLE, rackLinkBps: gbitps(2) })
    expect(b.binding).toBe('rackLink')
    expect(b.peerLowerBoundSeconds).toBe(2000)
  })

  it('rejects nonsense', () => {
    expect(() => computeBounds({ ...PRODUCTION_EXAMPLE, hosts: 0 })).toThrow(RangeError)
  })
})
