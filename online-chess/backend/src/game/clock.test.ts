import { describe, expect, it } from 'vitest'
import { chargeMove, elapsedBeforeOutage, hasFlagged, lagCredit, msUntilFlag } from './clock.js'

describe('clock arithmetic', () => {
  it('adds the increment after charging the move', () => {
    expect(chargeMove({ remainingMs: 10_000, elapsedMs: 3_000, lagMs: 0, capMs: 300, incrementMs: 2_000 })).toEqual({ creditMs: 0, chargedMs: 3_000, flagged: false, remainingAfterMs: 9_000 })
  })

  it('never credits more than the cap, more than the reported lag, or more than the elapsed time', () => {
    expect(lagCredit(5_000, 2_000, 300)).toBe(300)
    expect(lagCredit(5_000, 120, 300)).toBe(120)
    expect(lagCredit(80, 2_000, 300)).toBe(80)
    expect(lagCredit(5_000, undefined, 300)).toBe(0)
    expect(lagCredit(5_000, -50, 300)).toBe(0)
    expect(lagCredit(5_000, Number.NaN, 300)).toBe(0)
    for (const lag of [0, 50, 299, 300, 301, 10_000]) {
      expect(chargeMove({ remainingMs: 60_000, elapsedMs: 4_000, lagMs: lag, capMs: 300, incrementMs: 0 }).creditMs).toBeLessThanOrEqual(300)
    }
  })

  it('flags when the charged time reaches the remaining time', () => {
    expect(chargeMove({ remainingMs: 1_000, elapsedMs: 1_000, lagMs: 0, capMs: 300, incrementMs: 5_000 })).toMatchObject({ flagged: true, remainingAfterMs: 0 })
    expect(chargeMove({ remainingMs: 1_000, elapsedMs: 1_250, lagMs: 300, capMs: 300, incrementMs: 0 })).toMatchObject({ flagged: false, remainingAfterMs: 50 })
  })

  it('the flag timer and a late move agree: past remaining + cap nothing can save the move', () => {
    for (const elapsed of [1_301, 1_500, 5_000]) {
      expect(hasFlagged(elapsed, 1_000, 300)).toBe(true)
      expect(chargeMove({ remainingMs: 1_000, elapsedMs: elapsed, lagMs: 10_000, capMs: 300, incrementMs: 0 }).flagged).toBe(true)
    }
    expect(hasFlagged(1_300, 1_000, 300)).toBe(false)
    expect(msUntilFlag(200, 1_000, 300)).toBe(1_101)
  })

  it('a takeover charges time while the old writer was alive, not the outage', () => {
    // Last move at t=10 s, old writer renewed until 12 s, takeover at 16 s: charge 2 s.
    expect(elapsedBeforeOutage(10_000, 16_000, 12_000)).toBe(2_000)
    // Renewal just before the move: the writer was alive at the move, nothing charged.
    expect(elapsedBeforeOutage(10_000, 16_000, 9_500)).toBe(0)
    // No information: charge the wall clock.
    expect(elapsedBeforeOutage(10_000, 16_000, null)).toBe(6_000)
    // The old writer still alive (lost the lease, kept renewing its instance): charge it all.
    expect(elapsedBeforeOutage(10_000, 16_000, 17_000)).toBe(6_000)
  })
})
