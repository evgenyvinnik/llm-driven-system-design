/**
 * Matchmaking rules, pure. A ticket's acceptable rating range widens in steps the
 * longer it waits, up to a cap. Two tickets pair when each is inside the other's
 * range, so a long-waiting player can't drag a fresh one into a lopsided game.
 * @module matchmaking/range
 */

export interface RangeParams {
  baseRange: number
  stepMs: number
  stepRange: number
  maxRange: number
}

export interface TicketLike {
  id: string
  userId: string
  rating: number
  createdAtMs: number
}

export function rangeFor(waitMs: number, p: RangeParams): number {
  const steps = Math.floor(Math.max(0, waitMs) / p.stepMs)
  return Math.min(p.maxRange, p.baseRange + steps * p.stepRange)
}

/** When the range will next widen (null once it is at the cap). */
export function nextWidenInMs(waitMs: number, p: RangeParams): number | null {
  if (rangeFor(waitMs, p) >= p.maxRange) return null
  return p.stepMs - (Math.max(0, waitMs) % p.stepMs)
}

export interface Pair<T extends TicketLike> {
  a: T
  b: T
  /** The narrower of the two ranges at pairing time, recorded on both tickets. */
  range: number
}

/**
 * Oldest ticket first: each takes the closest-rated compatible partner still
 * unpaired. The caller must hold locks on every ticket passed in, so a ticket can
 * only ever appear in one pair.
 */
export function choosePairs<T extends TicketLike>(tickets: T[], nowMs: number, p: RangeParams): Pair<T>[] {
  const sorted = [...tickets].sort((x, y) => x.createdAtMs - y.createdAtMs || x.id.localeCompare(y.id))
  const taken = new Set<string>()
  const pairs: Pair<T>[] = []
  for (const a of sorted) {
    if (taken.has(a.id)) continue
    const rangeA = rangeFor(nowMs - a.createdAtMs, p)
    let best: T | null = null
    let bestGap = Infinity
    for (const b of sorted) {
      if (b.id === a.id || taken.has(b.id) || b.userId === a.userId) continue
      const gap = Math.abs(a.rating - b.rating)
      const allowed = Math.min(rangeA, rangeFor(nowMs - b.createdAtMs, p))
      if (gap <= allowed && gap < bestGap) {
        best = b
        bestGap = gap
      }
    }
    if (best) {
      taken.add(a.id)
      taken.add(best.id)
      pairs.push({ a, b: best, range: Math.min(rangeA, rangeFor(nowMs - best.createdAtMs, p)) })
    }
  }
  return pairs
}
