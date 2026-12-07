import { describe, expect, it } from 'vitest'
import { RateMeter, TokenBucket } from './token-bucket.js'

describe('token bucket (GCRA reservations)', () => {
  it('hands out back-to-back slots and counts bytes as sent at the end of the slot', () => {
    let now = 1000
    const b = new TokenBucket(1024, () => now) // 1 KiB/s
    expect(b.reserve(512)).toBe(1500)
    expect(b.reserve(512)).toBe(2000)
    expect(b.backlogMs()).toBe(1000)
    now = 5000 // idle time is not banked: no burst after a quiet period
    expect(b.reserve(1024)).toBe(6000)
  })

  it('never lets more than rate × elapsed through', () => {
    const now = 0
    const b = new TokenBucket(4096, () => now)
    let last = 0
    for (let i = 0; i < 100; i++) last = b.reserve(1024)
    expect(last).toBeGreaterThanOrEqual((100 * 1024 * 1000) / 4096)
  })

  it('a live rate change rescales the queued backlog', () => {
    let now = 0
    const b = new TokenBucket(4096, () => now)
    b.reserve(4096) // booked until 1000 ms
    b.setRate(1024) // 4x slower: the remaining backlog stretches
    expect(b.backlogMs()).toBe(4000)
    expect(b.reserve(1024)).toBe(5000)
    b.setRate(4096) // and shrinks back: 5000 ms booked at 1 KiB/s is 1250 ms at 4 KiB/s
    now = 1000
    expect(b.backlogMs()).toBe(250)
  })

  it('rate meter reports bytes per second over its window', () => {
    let now = 0
    const m = new RateMeter(2000, () => now)
    m.add(1000)
    now = 1000
    m.add(1000)
    expect(m.rate()).toBe(1000)
    now = 4000
    expect(m.rate()).toBe(0)
  })
})
