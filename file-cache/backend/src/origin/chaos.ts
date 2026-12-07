/**
 * Armed-count chaos switches for the origin proxy. Each switch fires on the
 * next N matching requests (optionally only for paths containing a filter),
 * then disarms itself, so a test or a demo can break exactly one download
 * without touching the rest of the traffic.
 * @module origin/chaos
 */
export const CHAOS_NAMES = ['error500', 'truncate', 'wrongLength', 'etagChange', 'outage'] as const
export type ChaosName = (typeof CHAOS_NAMES)[number]

export const CHAOS_DESCRIPTIONS: Record<ChaosName, string> = {
  error500: 'Answer 500 instead of the object',
  truncate: 'Send the full Content-Length, then close the connection halfway',
  wrongLength: 'Declare and send 1 KiB fewer bytes than the object has',
  etagChange: 'Write a new version of the object halfway through the download',
  outage: 'Drop every connection (origin down)',
}

export interface ChaosSwitch {
  name: ChaosName
  remaining: number
  pathFilter: string | null
  fired: number
}

export class ChaosState {
  latencyMs: number
  bandwidthBps: number
  private switches = new Map<ChaosName, ChaosSwitch>()

  constructor(latencyMs: number, bandwidthBps: number) {
    this.latencyMs = latencyMs
    this.bandwidthBps = bandwidthBps
    for (const name of CHAOS_NAMES) this.switches.set(name, { name, remaining: 0, pathFilter: null, fired: 0 })
  }

  arm(name: ChaosName, count: number, pathFilter: string | null): ChaosSwitch {
    const s = this.switches.get(name)!
    s.remaining = Math.max(0, Math.floor(count))
    s.pathFilter = pathFilter || null
    return s
  }

  disarmAll(): void {
    for (const s of this.switches.values()) {
      s.remaining = 0
      s.pathFilter = null
    }
  }

  /** True (and one charge used) if the switch fires for this path. */
  take(name: ChaosName, path: string): boolean {
    const s = this.switches.get(name)!
    if (s.remaining <= 0) return false
    if (s.pathFilter && !path.includes(s.pathFilter)) return false
    s.remaining--
    s.fired++
    return true
  }

  /** Outage is checked without consuming a charge by HEAD-like probes too. */
  peek(name: ChaosName, path: string): boolean {
    const s = this.switches.get(name)!
    return s.remaining > 0 && (!s.pathFilter || path.includes(s.pathFilter))
  }

  snapshot() {
    return {
      latencyMs: this.latencyMs,
      bandwidthBps: this.bandwidthBps,
      switches: CHAOS_NAMES.map((n) => ({ ...this.switches.get(n)!, description: CHAOS_DESCRIPTIONS[n] })),
    }
  }
}
