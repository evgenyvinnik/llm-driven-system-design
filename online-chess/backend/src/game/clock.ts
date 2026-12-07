/**
 * Clock arithmetic. Pure functions of server-measured monotonic time; the client
 * never supplies a duration that is trusted.
 *
 * Rules:
 * - No clock runs before ply 2 (each side's first move is covered by the abort window).
 * - Elapsed time is measured by the writer from the moment the turn started to the
 *   moment the move *arrived* at the writer (not when it was processed).
 * - Lag compensation: the gateway measures each socket's round-trip time and sends
 *   half of it as `lagMs`. The writer credits min(lagMs, capMs, elapsed). A client
 *   that slows its pongs to look laggy gains at most capMs per move.
 * - The flag timer fires at remaining + capMs, because a move already in flight could
 *   still be credited up to capMs. A move whose charged time reaches the remaining
 *   time flags on arrival, so the timer and a late move always agree.
 * @module game/clock
 */

export interface ChargeInput {
  remainingMs: number
  elapsedMs: number
  /** Gateway-estimated one-way latency for the mover's socket; absent = 0. */
  lagMs: number | undefined
  capMs: number
  incrementMs: number
}

export interface ChargeResult {
  creditMs: number
  chargedMs: number
  flagged: boolean
  /** Remaining after the move, increment included. 0 when flagged. */
  remainingAfterMs: number
}

export function lagCredit(elapsedMs: number, lagMs: number | undefined, capMs: number): number {
  const lag = Number.isFinite(lagMs) ? Math.max(0, lagMs as number) : 0
  return Math.max(0, Math.min(lag, capMs, elapsedMs))
}

export function chargeMove(input: ChargeInput): ChargeResult {
  const elapsed = Math.max(0, input.elapsedMs)
  const creditMs = Math.round(lagCredit(elapsed, input.lagMs, input.capMs))
  const chargedMs = Math.round(elapsed - creditMs)
  if (chargedMs >= input.remainingMs) {
    return { creditMs, chargedMs, flagged: true, remainingAfterMs: 0 }
  }
  return { creditMs, chargedMs, flagged: false, remainingAfterMs: input.remainingMs - chargedMs + input.incrementMs }
}

/** True when even the largest possible lag credit couldn't save the side to move. */
export function hasFlagged(elapsedMs: number, remainingMs: number, capMs: number): boolean {
  return elapsedMs > remainingMs + capMs
}

/** Milliseconds until the flag timer should fire. */
export function msUntilFlag(elapsedMs: number, remainingMs: number, capMs: number): number {
  return Math.max(0, remainingMs + capMs - elapsedMs) + 1
}

/**
 * Clock credit for a writer takeover. The old writer's last renewal is the last
 * moment it is known to have been running the clock; time after that until the
 * takeover is the platform's outage, and is not charged to the player. The
 * uncertainty is one renewal interval, resolved in the player's favour (a renewal
 * before clock_at means the writer was alive when it committed the last move).
 * No information at all charges the full wall-clock time: never invent a credit.
 */
export function elapsedBeforeOutage(clockAtMs: number, nowMs: number, lastRenewalMs: number | null): number {
  const wall = Math.max(0, nowMs - clockAtMs)
  if (lastRenewalMs === null) return wall
  return Math.min(wall, Math.max(0, lastRenewalMs - clockAtMs))
}
