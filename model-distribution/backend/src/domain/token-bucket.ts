/**
 * A reservation token bucket (GCRA). Each reservation of n bytes gets the next
 * slot of n / rate seconds, back to back and in FIFO order, and the bytes count
 * as sent at the END of the slot. That makes the bucket strict: nothing moves
 * faster than the rate, so the bandwidth lower bounds in domain/bounds hold for
 * measured runs.
 *
 * reserve() and the wait are separate so a receiver and a sender can hold
 * slots on their own buckets at the same time; the chunk takes as long as the
 * slower of the two, not the sum.
 * @module domain/token-bucket
 */

const MIN_RATE = 1024

export class TokenBucket {
  /** Theoretical arrival time: when the last reserved slot ends (ms). */
  private tat = 0

  constructor(
    private rateBps: number,
    private readonly now: () => number = Date.now,
  ) {
    this.rateBps = Math.max(MIN_RATE, rateBps)
  }

  get rate(): number {
    return this.rateBps
  }

  /**
   * Changes the rate live. Slots already handed out keep their times; the
   * queued backlog is rescaled so a cap change takes effect within one chunk.
   */
  setRate(rateBps: number): void {
    const next = Math.max(MIN_RATE, rateBps)
    const t = this.now()
    if (this.tat > t) this.tat = t + ((this.tat - t) * this.rateBps) / next
    this.rateBps = next
  }

  /** Reserves a slot for n bytes; returns the time (ms) at which they count as sent. */
  reserve(bytes: number): number {
    const t = this.now()
    const start = Math.max(t, this.tat)
    this.tat = start + (bytes / this.rateBps) * 1000
    return this.tat
  }

  /** How far into the future the bucket is booked (ms). */
  backlogMs(): number {
    return Math.max(0, this.tat - this.now())
  }

  async take(bytes: number): Promise<void> {
    await sleepUntil(this.reserve(bytes), this.now)
  }
}

export function sleepUntil(at: number, now: () => number = Date.now): Promise<void> {
  const ms = at - now()
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()
}

/** A sliding one-second byte counter, for reported throughput. */
export class RateMeter {
  private events: { at: number; bytes: number }[] = []
  constructor(
    private readonly windowMs = 2000,
    private readonly now: () => number = Date.now,
  ) {}

  add(bytes: number): void {
    this.events.push({ at: this.now(), bytes })
  }

  /** Bytes per second over the window. */
  rate(): number {
    const cutoff = this.now() - this.windowMs
    while (this.events.length > 0 && this.events[0].at < cutoff) this.events.shift()
    const total = this.events.reduce((s, e) => s + e.bytes, 0)
    return (total * 1000) / this.windowMs
  }
}
