/**
 * Turns a finished distribution's final live view into the numbers the
 * experiments compare: time until every host is complete, origin egress (in
 * copies of the file), the slowest host, same- versus cross-rack bytes, and
 * the lower bound the run is measured against.
 * @module control/summary
 */
import { computeBounds, type Bounds } from '../domain/bounds.js'
import { MiB } from '../shared/config.js'
import type { LiveView } from '../tracker/views.js'

export interface DistParams {
  fileSize: number
  chunkSize: number
  chunkCount: number
  hosts: number
  originMiBps: number
  hostCapMiBps: number
  minHostCapMiBps?: number
  rackLinkMiBps: number
  racks: number
}

export interface DistSummary {
  outcome: 'completed' | 'failed'
  reason?: string
  timeToAllCompleteS: number | null
  hostsCompleted: number
  hostsLost: string[]
  hostsRejected: number
  slowestHost: { id: string; seconds: number } | null
  medianHostS: number | null
  meanHostS: number | null
  perHost: { id: string; rack: string; seconds: number | null; fromOrigin: number; sameRack: number; crossRack: number; uploaded: number; corrupt: number; resumed: number }[]
  originEgressBytes: number
  originCopies: number
  sameRackBytes: number
  crossRackBytes: number
  corruptRejected: number
  bannedPeers: string[]
  bounds: Bounds
  /** Measured time over the bound that applies to the strategy (origin-only: N copies; otherwise the peer bound). */
  boundForStrategyS: number
  measuredOverBound: number | null
}

export function summarize(
  live: LiveView,
  params: DistParams,
  startedAtMs: number,
  originEgressBytes: number,
  outcome: 'completed' | 'failed' = 'completed',
  reason?: string,
): DistSummary {
  const liveHosts = live.hosts.filter((h) => h.live)
  const done = liveHosts.filter((h) => h.haveCount === live.chunkCount && live.chunkCount > 0)
  const perHost = live.hosts.map((h) => ({
    id: h.id,
    rack: h.rack,
    seconds: h.completedAt ? Math.max(0, (h.completedAt - startedAtMs) / 1000) : null,
    fromOrigin: h.bytesFromOrigin,
    sameRack: h.bytesSameRack,
    crossRack: h.bytesCrossRack,
    uploaded: h.bytesUploaded,
    corrupt: h.corruptRejected,
    resumed: h.resumedChunks,
  }))
  const times = perHost.filter((p) => p.seconds !== null && done.some((d) => d.id === p.id)).map((p) => ({ id: p.id, s: p.seconds! }))
  times.sort((a, b) => a.s - b.s)
  const slowest = times[times.length - 1]
  const n = Math.max(1, done.length)
  const capBps = params.hostCapMiBps * MiB
  const bounds = computeBounds({
    fileBytes: params.fileSize,
    hosts: n,
    originBps: params.originMiBps * MiB,
    hostDownBps: capBps,
    hostUpBps: capBps,
    rackLinkBps: params.racks > 1 ? params.rackLinkMiBps * MiB : undefined,
    chunkBytes: params.chunkSize,
  })
  const boundForStrategyS = live.strategy === 'origin-only' ? Math.max(bounds.originOnlySeconds, bounds.hostDownloadSeconds) : bounds.peerLowerBoundSeconds
  const timeToAll = slowest ? slowest.s : null
  return {
    outcome,
    reason,
    timeToAllCompleteS: timeToAll,
    hostsCompleted: done.length,
    hostsLost: live.hosts.filter((h) => !h.live).map((h) => h.id),
    hostsRejected: live.hosts.filter((h) => h.state === 'rejected').length,
    slowestHost: slowest ? { id: slowest.id, seconds: slowest.s } : null,
    medianHostS: times.length > 0 ? times[Math.floor(times.length / 2)].s : null,
    meanHostS: times.length > 0 ? times.reduce((s, t) => s + t.s, 0) / times.length : null,
    perHost,
    originEgressBytes,
    originCopies: params.fileSize > 0 ? originEgressBytes / params.fileSize : 0,
    sameRackBytes: live.totals.bytesSameRack,
    crossRackBytes: live.totals.bytesCrossRack,
    corruptRejected: live.totals.corruptRejected,
    bannedPeers: live.scores.filter((s) => s.banned).map((s) => s.source),
    bounds,
    boundForStrategyS,
    measuredOverBound: timeToAll !== null ? timeToAll / boundForStrategyS : null,
  }
}
