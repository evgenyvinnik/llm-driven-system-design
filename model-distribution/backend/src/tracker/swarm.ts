/**
 * The tracker's in-memory view of the swarm: which chunks each host has (from
 * heartbeats and have-messages), the assignments in flight, and per-distribution
 * strategy state (tree layout, seeds, peer scores).
 *
 * All of it is soft state. Hosts' disks are the truth about chunks, so a
 * restarted tracker starts empty and is whole again after one heartbeat round;
 * distributions and strikes are reloaded from PostgreSQL.
 * @module tracker/swarm
 */
import { Bitmap } from '../domain/bitmap.js'
import type { SignedManifest } from '../domain/manifest.js'
import { PeerScores } from '../domain/penalties.js'
import { config } from '../shared/config.js'
import { assignSeconds } from '../shared/metrics.js'
import {
  buildTree,
  getStrategy,
  ORIGIN,
  type Assignment,
  type DistributionPolicy,
  type PeerState,
  type SeedingName,
  type StrategyName,
  type SwarmSnapshot,
} from '../strategies/index.js'

export interface HostVersion {
  state: string
  have: Bitmap
  chunkCount: number
  distributionId: string | null
}

export interface HostCounters {
  distributionId: string
  version: string
  startedAt: number
  completedAt: number | null
  bytesFromOrigin: number
  bytesSameRack: number
  bytesCrossRack: number
  bytesUploaded: number
  chunksFetched: number
  corruptRejected: number
  resumedChunks: number
}

export interface HostEntry {
  id: string
  rack: string
  url: string
  lastSeen: number
  firstSeen: number
  startedAt: number
  lastHaveSeq: number
  current: string | null
  previous: string | null
  capMiBps: number
  slowed: boolean
  corruptTransitPending: number
  versions: Map<string, HostVersion>
  rates: Record<string, number>
  health: Record<string, unknown>
  serving: unknown[]
  counters: Map<string, HostCounters>
  lostReported: boolean
}

export interface DistRuntime {
  id: string
  version: string
  kind: 'release' | 'experiment'
  strategy: StrategyName
  seeding: SeedingName
  seeds: string[]
  status: string
  startedAt: number
  completedAt: number | null
  chunkCount: number
  chunkSize: number
  fileSize: number
  envelope: SignedManifest
  tree: Map<string, string>
  scores: PeerScores
  params: Record<string, unknown>
  experimentId: string | null
}

interface AssignmentRec {
  distributionId: string
  host: string
  hostRack: string
  chunk: number
  source: string
  sourceRack: string
  at: number
}

export interface HeartbeatBody {
  hostId: string
  rack: string
  url: string
  seq: number
  startedAt: number
  current: string | null
  previous: string | null
  capMiBps: number
  slowed: boolean
  corruptTransitPending?: number
  versions: { version: string; state: string; distributionId: string | null; chunkCount: number; have: string; haveCount: number }[]
  rates: Record<string, number>
  health: Record<string, unknown>
  serving: unknown[]
  counters: HostCounters[]
}

export interface HaveMsg {
  seq: number
  distributionId: string
  version: string
  chunk: number
  lost?: boolean
}

export class UnknownHostError extends Error {}

export class Swarm {
  readonly hosts = new Map<string, HostEntry>()
  readonly registry = new Map<string, { rack: string }>()
  readonly dists = new Map<string, DistRuntime>()
  private assignments = new Map<string, AssignmentRec>()
  private reverify = new Map<string, { version: string; chunk: number }[]>()
  readonly startedAt: number

  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now()
  }

  isLive(h: HostEntry | undefined): boolean {
    return !!h && this.now() - h.lastSeen < config.tracker.hostTimeoutMs
  }

  /** Applies a full heartbeat. Returns whether the host was unknown and whether it had been lost. */
  heartbeat(b: HeartbeatBody): { isNew: boolean; returned: boolean; entry: HostEntry } {
    const now = this.now()
    const prior = this.hosts.get(b.hostId)
    const returned = !!prior && !this.isLive(prior)
    const entry: HostEntry = prior ?? {
      id: b.hostId,
      rack: b.rack,
      url: b.url,
      lastSeen: now,
      firstSeen: now,
      startedAt: b.startedAt,
      lastHaveSeq: 0,
      current: null,
      previous: null,
      capMiBps: b.capMiBps,
      slowed: false,
      corruptTransitPending: 0,
      versions: new Map(),
      rates: {},
      health: {},
      serving: [],
      counters: new Map(),
      lostReported: false,
    }
    // A heartbeat built before a have-message we already applied must not erase that bit: merge instead.
    const stale = b.seq < entry.lastHaveSeq
    const versions = new Map<string, HostVersion>()
    for (const v of b.versions) {
      const size = v.chunkCount
      let have = v.have ? Bitmap.fromBase64(v.have, size) : new Bitmap(size)
      const old = entry.versions.get(v.version)
      if (stale && old && old.have.size === size) {
        const merged = have.clone()
        for (const i of old.have.indices()) merged.set(i)
        have = merged
      }
      versions.set(v.version, { state: v.state, have, chunkCount: size, distributionId: v.distributionId })
    }
    Object.assign(entry, {
      rack: b.rack,
      url: b.url,
      lastSeen: now,
      startedAt: b.startedAt,
      current: b.current,
      previous: b.previous,
      capMiBps: b.capMiBps,
      slowed: b.slowed,
      corruptTransitPending: b.corruptTransitPending ?? 0,
      versions,
      rates: b.rates,
      health: b.health,
      serving: b.serving,
      counters: new Map(b.counters.map((c) => [c.distributionId, c])),
      lostReported: false,
    })
    this.hosts.set(b.hostId, entry)
    if (!this.registry.has(b.hostId)) this.registry.set(b.hostId, { rack: b.rack })
    return { isNew: !prior, returned, entry }
  }

  /** Applies have-messages. Throws UnknownHostError if the host hasn't heartbeated since this tracker started. */
  have(hostId: string, messages: HaveMsg[]): void {
    const entry = this.hosts.get(hostId)
    if (!entry) throw new UnknownHostError(hostId)
    entry.lastSeen = this.now()
    for (const m of messages) {
      const dist = this.dists.get(m.distributionId)
      let v = entry.versions.get(m.version)
      if (!v) {
        const size = dist?.chunkCount ?? 0
        if (size === 0) continue
        v = { state: 'downloading', have: new Bitmap(size), chunkCount: size, distributionId: m.distributionId }
        entry.versions.set(m.version, v)
      }
      if (m.lost) v.have.clear(m.chunk)
      else v.have.set(m.chunk)
      entry.lastHaveSeq = Math.max(entry.lastHaveSeq, m.seq)
      this.assignments.delete(`${m.distributionId}:${hostId}:${m.chunk}`)
    }
  }

  clearAssignment(distributionId: string, hostId: string, chunk: number): void {
    this.assignments.delete(`${distributionId}:${hostId}:${chunk}`)
  }

  queueReverify(hostId: string, version: string, chunk: number): void {
    const list = this.reverify.get(hostId) ?? []
    if (!list.some((r) => r.version === version && r.chunk === chunk)) list.push({ version, chunk })
    this.reverify.set(hostId, list)
  }

  private scrubs = new Map<string, Set<string>>()

  queueScrub(hostId: string, version: string): void {
    const set = this.scrubs.get(hostId) ?? new Set<string>()
    set.add(version)
    this.scrubs.set(hostId, set)
  }

  takeScrubs(hostId: string): string[] {
    const list = [...(this.scrubs.get(hostId) ?? [])]
    this.scrubs.delete(hostId)
    return list
  }

  takeReverify(hostId: string): { version: string; chunk: number }[] {
    const list = this.reverify.get(hostId) ?? []
    this.reverify.delete(hostId)
    return list
  }

  expireAssignments(): void {
    const cutoff = this.now() - config.tracker.assignmentTtlMs
    for (const [k, a] of this.assignments) {
      if (a.at < cutoff || !this.isLive(this.hosts.get(a.host))) this.assignments.delete(k)
    }
  }

  /**
   * The distributions a host should be working on: every running one, plus the newest completed
   * release as catch-up work for hosts that were down. Catch-up never evicts anything on the host.
   */
  desiredFor(): { id: string; version: string; kind: 'release' | 'experiment'; catchUp: boolean }[] {
    const running = [...this.dists.values()].filter((d) => d.status === 'running')
    const latestDone = [...this.dists.values()]
      .filter((d) => d.status === 'completed' && d.kind === 'release')
      .sort((a, b) => b.startedAt - a.startedAt)[0]
    const out = running.map((d) => ({ id: d.id, version: d.version, kind: d.kind, catchUp: false }))
    if (latestDone && !running.some((d) => d.version === latestDone.version)) {
      out.push({ id: latestDone.id, version: latestDone.version, kind: latestDone.kind, catchUp: true })
    }
    return out
  }

  addDistribution(d: Omit<DistRuntime, 'tree' | 'scores'> & { strikes: { source: string; reporter: string; chunk: number }[] }): DistRuntime {
    const hosts = [...this.registry.entries()].map(([id, r]) => ({ id, rack: r.rack }))
    const rt: DistRuntime = { ...d, tree: buildTree(hosts, config.tracker.treeFanout), scores: PeerScores.from(d.strikes, config.tracker.banStrikes) }
    this.dists.set(d.id, rt)
    return rt
  }

  private policyFor(d: DistRuntime): DistributionPolicy {
    return {
      strategy: d.strategy,
      seeding: d.seeding,
      seeds: d.seeds,
      maxUploadsPerPeer: config.tracker.maxUploadsPerPeer,
      originConcurrency: d.strategy === 'origin-only' ? 10_000 : config.tracker.originConcurrency,
      maxCrossRackPerRequest: 1,
    }
  }

  snapshot(d: DistRuntime): SwarmSnapshot {
    const uploads = new Map<string, number>()
    const originInFlight = new Map<number, number>()
    const rackInFlight = new Map<string, Set<number>>()
    let originUploads = 0
    for (const a of this.assignments.values()) {
      if (a.source === ORIGIN) originUploads++
      else uploads.set(a.source, (uploads.get(a.source) ?? 0) + 1)
      if (a.distributionId !== d.id) continue
      if (a.source === ORIGIN) originInFlight.set(a.chunk, (originInFlight.get(a.chunk) ?? 0) + 1)
      if (a.sourceRack !== a.hostRack) {
        const set = rackInFlight.get(a.hostRack) ?? new Set<number>()
        set.add(a.chunk)
        rackInFlight.set(a.hostRack, set)
      }
    }
    const ids = new Set([...this.registry.keys(), ...this.hosts.keys()])
    const peers: PeerState[] = [...ids].sort().map((id) => {
      const h = this.hosts.get(id)
      const v = h?.versions.get(d.version)
      const usable = v && v.have.size === d.chunkCount && v.state !== 'rejected' && v.state !== 'evicted'
      return {
        id,
        rack: h?.rack ?? this.registry.get(id)?.rack ?? 'r?',
        live: this.isLive(h),
        banned: d.scores.isBanned(id),
        have: usable ? v.have : new Bitmap(d.chunkCount),
        uploads: uploads.get(id) ?? 0,
      }
    })
    return { chunkCount: d.chunkCount, peers, originUploads, originInFlight, rackInFlight, tree: d.tree }
  }

  assign(
    hostId: string,
    distributionId: string,
    want: number,
    inflight: number[],
    exclude: { chunk: number; sources: string[] }[],
  ): { chunk: number; source: string; url: string; rack: string }[] {
    const d = this.dists.get(distributionId)
    const me = this.hosts.get(hostId)
    if (!me) throw new UnknownHostError(hostId)
    if (!d || (d.status !== 'running' && d.status !== 'completed')) return []
    me.lastSeen = this.now()
    // Assignments the host no longer reports in flight are finished or abandoned.
    const inflightSet = new Set(inflight)
    for (const [k, a] of this.assignments) {
      if (a.host === hostId && a.distributionId === distributionId && !inflightSet.has(a.chunk) && this.now() - a.at > 2000) this.assignments.delete(k)
    }
    const snap = this.snapshot(d)
    const stop = assignSeconds.startTimer({ strategy: d.strategy })
    const picks: Assignment[] = getStrategy(d.strategy).assign(
      snap,
      { requester: hostId, want, inflight: inflightSet, exclude: new Map(exclude.map((e) => [e.chunk, new Set(e.sources)])) },
      this.policyFor(d),
      Math.random,
    )
    stop()
    const out: { chunk: number; source: string; url: string; rack: string }[] = []
    for (const p of picks) {
      const src = p.source === ORIGIN ? null : this.hosts.get(p.source)
      if (p.source !== ORIGIN && !src) continue
      const rack = src?.rack ?? ORIGIN
      this.assignments.set(`${distributionId}:${hostId}:${p.chunk}`, {
        distributionId,
        host: hostId,
        hostRack: me.rack,
        chunk: p.chunk,
        source: p.source,
        sourceRack: rack,
        at: this.now(),
      })
      out.push({ chunk: p.chunk, source: p.source, url: src?.url ?? config.originUrl, rack })
    }
    return out
  }

  inflightCount(): number {
    return this.assignments.size
  }
}
