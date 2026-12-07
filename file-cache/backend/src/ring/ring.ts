/**
 * Consistent hashing with virtual nodes, plus an optional bounded-load lookup.
 *
 * The routing key is `namespace/path`, never the version, so every version
 * of a file and every revalidation of it land on one owner: cross-node
 * single-flight comes from routing, not from a distributed lock. Every router
 * builds the same ring from the same member list, and the preference list
 * (owner, then the next distinct nodes clockwise) is deterministic, so when an
 * owner dies all routers fail over to the same successor and requests for a
 * key still converge on one node.
 * @module ring/ring
 */
import { createHash } from 'node:crypto'

export interface RingMember {
  id: string
  url: string
}

function point(label: string): number {
  return createHash('sha256').update(label).digest().readUInt32BE(0)
}

export class HashRing {
  private points: { at: number; id: string }[] = []
  readonly members: Map<string, RingMember>

  constructor(
    members: RingMember[],
    readonly vnodes = 128,
  ) {
    this.members = new Map(members.map((m) => [m.id, m]))
    for (const m of members) {
      for (let v = 0; v < vnodes; v++) this.points.push({ at: point(`${m.id}#${v}`), id: m.id })
    }
    this.points.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  }

  get size(): number {
    return this.members.size
  }

  private firstIndex(h: number): number {
    let lo = 0
    let hi = this.points.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.points[mid].at < h) lo = mid + 1
      else hi = mid
    }
    return lo === this.points.length ? 0 : lo
  }

  /** Owner first, then distinct successors clockwise. */
  preferenceList(key: string, n = this.members.size): RingMember[] {
    if (this.points.length === 0) return []
    const out: RingMember[] = []
    const seen = new Set<string>()
    const start = this.firstIndex(point(key))
    for (let i = 0; i < this.points.length && out.length < n; i++) {
      const id = this.points[(start + i) % this.points.length].id
      if (seen.has(id)) continue
      seen.add(id)
      out.push(this.members.get(id)!)
    }
    return out
  }

  owner(key: string): RingMember | null {
    return this.preferenceList(key, 1)[0] ?? null
  }

  /**
   * Consistent hashing with bounded loads (Mirrokni, Thorup, Zadimoghaddam):
   * walk the preference list and take the first node whose current load is
   * under ceil((1 + epsilon) * average). Spreads a hot key's overflow, at the
   * price of a second copy (and a second origin fetch) on the spill node.
   */
  boundedOwner(key: string, loads: Map<string, number>, epsilon: number): RingMember | null {
    const prefs = this.preferenceList(key)
    if (prefs.length === 0) return null
    let total = 1 // count the request being placed
    for (const id of this.members.keys()) total += loads.get(id) ?? 0
    const cap = Math.ceil(((1 + epsilon) * total) / this.members.size)
    return prefs.find((m) => (loads.get(m.id) ?? 0) < cap) ?? prefs[0]
  }

  /** Share of the hash space each node owns (for the dashboard). */
  shares(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const id of this.members.keys()) out[id] = 0
    const n = this.points.length
    for (let i = 0; i < n; i++) {
      const prev = i === 0 ? this.points[n - 1].at - 2 ** 32 : this.points[i - 1].at
      out[this.points[i].id] += (this.points[i].at - prev) / 2 ** 32
    }
    return out
  }
}
