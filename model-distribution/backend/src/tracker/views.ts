/**
 * The read models the tracker publishes to Valkey once a second: one live view
 * per distribution (the hosts × chunks grid, per-host progress and rates, rack
 * link usage) and one fleet view (liveness, activation pointers, caps, serving
 * load). The API and the controller read these, so neither talks to the
 * tracker directly, and a restarting tracker leaves the last view in place,
 * marked stale by its timestamp.
 * @module tracker/views
 */
import { config, MiB } from '../shared/config.js'
import type { DistRuntime, Swarm } from './swarm.js'

export interface LiveHost {
  id: string
  rack: string
  live: boolean
  state: string
  have: string
  haveCount: number
  downBps: number
  upBps: number
  originBps: number
  sameRackBps: number
  crossRackBps: number
  capMiBps: number
  slowed: boolean
  banned: boolean
  strikes: number
  startedAt: number | null
  completedAt: number | null
  bytesFromOrigin: number
  bytesSameRack: number
  bytesCrossRack: number
  bytesUploaded: number
  corruptRejected: number
  resumedChunks: number
}

export function liveView(swarm: Swarm, d: DistRuntime, rackLinkBps: number, originBps: number) {
  const ids = [...new Set([...swarm.registry.keys(), ...swarm.hosts.keys()])].sort()
  const hosts: LiveHost[] = ids.map((id) => {
    const h = swarm.hosts.get(id)
    const v = h?.versions.get(d.version)
    const c = h?.counters.get(d.id)
    const score = d.scores.score(id)
    const usable = v && v.have.size === d.chunkCount
    return {
      id,
      rack: h?.rack ?? swarm.registry.get(id)?.rack ?? 'r?',
      live: swarm.isLive(h),
      state: v?.state ?? 'unknown',
      have: usable ? v.have.toBase64() : '',
      haveCount: usable ? v.have.count() : 0,
      downBps: h?.rates.downBps ?? 0,
      upBps: h?.rates.upBps ?? 0,
      originBps: h?.rates.originBps ?? 0,
      sameRackBps: h?.rates.sameRackBps ?? 0,
      crossRackBps: h?.rates.crossRackBps ?? 0,
      capMiBps: h?.capMiBps ?? config.net.hostCapMiBps,
      slowed: h?.slowed ?? false,
      banned: score.banned,
      strikes: score.strikes,
      startedAt: c?.startedAt ?? null,
      completedAt: c?.completedAt ?? null,
      bytesFromOrigin: c?.bytesFromOrigin ?? 0,
      bytesSameRack: c?.bytesSameRack ?? 0,
      bytesCrossRack: c?.bytesCrossRack ?? 0,
      bytesUploaded: c?.bytesUploaded ?? 0,
      corruptRejected: c?.corruptRejected ?? 0,
      resumedChunks: c?.resumedChunks ?? 0,
    }
  })
  const racks = [...new Set(hosts.map((h) => h.rack))].sort().map((rack) => {
    const members = ids.map((id) => swarm.hosts.get(id)).filter((h) => h && h.rack === rack && swarm.isLive(h))
    return {
      rack,
      upBps: members.reduce((s, h) => s + (h!.rates.crossUpBps ?? 0), 0),
      downBps: members.reduce((s, h) => s + (h!.rates.crossRackBps ?? 0) + (h!.rates.originBps ?? 0), 0),
      capBps: rackLinkBps,
    }
  })
  const sum = (k: keyof LiveHost) => hosts.reduce((s, h) => s + (Number(h[k]) || 0), 0)
  return {
    distributionId: d.id,
    version: d.version,
    kind: d.kind,
    strategy: d.strategy,
    seeding: d.seeding,
    seeds: d.seeds,
    status: d.status,
    chunkCount: d.chunkCount,
    chunkSize: d.chunkSize,
    fileSize: d.fileSize,
    startedAt: d.startedAt,
    at: Date.now(),
    trackerStartedAt: swarm.startedAt,
    hosts,
    links: {
      origin: { bps: hosts.reduce((s, h) => s + h.originBps, 0), capBps: originBps },
      racks,
    },
    totals: {
      bytesFromOrigin: sum('bytesFromOrigin'),
      bytesSameRack: sum('bytesSameRack'),
      bytesCrossRack: sum('bytesCrossRack'),
      corruptRejected: sum('corruptRejected'),
      complete: hosts.filter((h) => h.haveCount === d.chunkCount && d.chunkCount > 0).length,
      live: hosts.filter((h) => h.live).length,
      rejected: hosts.filter((h) => h.state === 'rejected').length,
    },
    scores: d.scores.list(),
    tree: d.strategy === 'tree' ? Object.fromEntries(d.tree) : null,
  }
}

export type LiveView = ReturnType<typeof liveView>

export function fleetView(swarm: Swarm, rackLinkBps: number) {
  const ids = [...new Set([...swarm.registry.keys(), ...swarm.hosts.keys()])].sort()
  return {
    at: Date.now(),
    trackerStartedAt: swarm.startedAt,
    rackLinkMiBps: rackLinkBps / MiB,
    distributions: [...swarm.dists.values()].map((d) => ({ id: d.id, version: d.version, status: d.status, kind: d.kind })),
    hosts: ids.map((id) => {
      const h = swarm.hosts.get(id)
      return {
        id,
        rack: h?.rack ?? swarm.registry.get(id)?.rack ?? 'r?',
        url: h?.url ?? null,
        live: swarm.isLive(h),
        lastSeenMsAgo: h ? Date.now() - h.lastSeen : null,
        startedAt: h?.startedAt ?? null,
        current: h?.current ?? null,
        previous: h?.previous ?? null,
        capMiBps: h?.capMiBps ?? null,
        slowed: h?.slowed ?? false,
        corruptTransitPending: h?.corruptTransitPending ?? 0,
        versions: h ? [...h.versions.entries()].map(([version, v]) => ({ version, state: v.state, haveCount: v.have.count(), chunkCount: v.chunkCount })) : [],
        rates: h?.rates ?? {},
        health: h?.health ?? {},
        serving: h?.serving ?? [],
      }
    }),
  }
}

export type FleetView = ReturnType<typeof fleetView>
