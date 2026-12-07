import { describe, expect, it } from 'vitest'
import { choosePairs, nextWidenInMs, rangeFor, type TicketLike } from './range.js'

const p = { baseRange: 100, stepMs: 5_000, stepRange: 50, maxRange: 400 }
const t = (id: string, rating: number, createdAtMs: number, userId = id): TicketLike => ({ id, userId, rating, createdAtMs })

describe('matchmaking range', () => {
  it('widens in steps the longer a ticket waits, up to the cap', () => {
    expect(rangeFor(0, p)).toBe(100)
    expect(rangeFor(4_999, p)).toBe(100)
    expect(rangeFor(5_000, p)).toBe(150)
    expect(rangeFor(12_000, p)).toBe(200)
    expect(rangeFor(10 * 60_000, p)).toBe(400)
    expect(nextWidenInMs(12_000, p)).toBe(3_000)
    expect(nextWidenInMs(10 * 60_000, p)).toBeNull()
  })

  it('pairs only when each ticket is inside the other’s range', () => {
    const now = 100_000
    // A waited long (range 400); B is fresh (range 100); 300 apart: not yet.
    expect(choosePairs([t('a', 1500, now - 60_000), t('b', 1800, now)], now, p)).toEqual([])
    // Twenty seconds later B's range is 300: they pair.
    expect(choosePairs([t('a', 1500, now - 60_000), t('b', 1800, now - 20_000)], now, p)).toHaveLength(1)
  })

  it('oldest first, closest rating wins, and no ticket or player appears in two pairs', () => {
    const now = 50_000
    const tickets = [t('a', 1500, 0), t('b', 1580, 10_000), t('c', 1510, 20_000), t('d', 1590, 30_000), t('e', 1505, 40_000, 'a')]
    const pairs = choosePairs(tickets, now, p)
    expect(pairs.map((x) => [x.a.id, x.b.id])).toEqual([
      ['a', 'c'],
      ['b', 'd'],
    ])
    const ids = pairs.flatMap((x) => [x.a.id, x.b.id])
    expect(new Set(ids).size).toBe(ids.length)
    // 'e' belongs to the same user as 'a': never paired with itself.
    expect(choosePairs([t('a', 1500, 0), t('e', 1500, 0, 'a')], now, p)).toEqual([])
  })

  it('a large random queue never double-pairs', () => {
    const now = 1_000_000
    const tickets = Array.from({ length: 300 }, (_, i) => t(`t${i}`, 1200 + ((i * 7919) % 900), now - ((i * 104_729) % 120_000), `u${i % 250}`))
    const pairs = choosePairs(tickets, now, p)
    const ids = pairs.flatMap((x) => [x.a.id, x.b.id])
    expect(new Set(ids).size).toBe(ids.length)
    for (const pr of pairs) {
      expect(pr.a.userId).not.toBe(pr.b.userId)
      expect(Math.abs(pr.a.rating - pr.b.rating)).toBeLessThanOrEqual(pr.range)
    }
  })
})
