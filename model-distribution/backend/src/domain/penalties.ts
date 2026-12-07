/**
 * Peer penalties. A receiver that gets a chunk whose hash doesn't match the
 * manifest reports the source; each distinct (reporter, chunk) pair is one
 * strike, and a source with enough strikes is banned for the rest of the
 * distribution. The origin is never banned: it holds the signed payload, so a
 * bad chunk from it is a transit fault, not a bad disk.
 *
 * Counting distinct reporters, not raw reports, keeps one confused host from
 * banning a healthy peer by reporting the same chunk over and over.
 * @module domain/penalties
 */

export interface StrikeRecord {
  source: string
  reporter: string
  chunk: number
}

export interface PeerScore {
  source: string
  strikes: number
  reporters: string[]
  banned: boolean
}

export class PeerScores {
  private strikes = new Map<string, Set<string>>()
  private reporters = new Map<string, Set<string>>()
  private banned = new Set<string>()

  constructor(private readonly banThreshold: number) {}

  /** Records a corrupt chunk. Returns the source's score and whether this report banned it. */
  record(s: StrikeRecord): PeerScore & { newlyBanned: boolean } {
    if (s.source === 'origin') return { source: 'origin', strikes: 0, reporters: [], banned: false, newlyBanned: false }
    const set = this.strikes.get(s.source) ?? new Set<string>()
    set.add(`${s.reporter}:${s.chunk}`)
    this.strikes.set(s.source, set)
    const reps = this.reporters.get(s.source) ?? new Set<string>()
    reps.add(s.reporter)
    this.reporters.set(s.source, reps)
    const wasBanned = this.banned.has(s.source)
    if (set.size >= this.banThreshold) this.banned.add(s.source)
    return { ...this.score(s.source), newlyBanned: !wasBanned && this.banned.has(s.source) }
  }

  isBanned(source: string): boolean {
    return this.banned.has(source)
  }

  score(source: string): PeerScore {
    return {
      source,
      strikes: this.strikes.get(source)?.size ?? 0,
      reporters: [...(this.reporters.get(source) ?? [])].sort(),
      banned: this.banned.has(source),
    }
  }

  list(): PeerScore[] {
    return [...this.strikes.keys()].sort().map((s) => this.score(s))
  }

  /** Rebuilds from persisted strikes (tracker restart). */
  static from(records: StrikeRecord[], banThreshold: number): PeerScores {
    const scores = new PeerScores(banThreshold)
    for (const r of records) scores.record(r)
    return scores
  }
}
