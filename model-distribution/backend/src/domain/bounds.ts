/**
 * Bandwidth lower bounds: the arithmetic that comes before any design.
 *
 * With file size F, N hosts, origin uplink Bo, per-host download cap Bd and
 * upload cap Bu, and a rack link C:
 *
 *   origin only        N·F / Bo          every copy leaves through one link
 *   single copy        F / Bo            at least one copy must leave the origin
 *   host download      F / Bd            every host must receive F
 *   aggregate upload   N·F / (Bo + N·Bu) every received byte is uploaded by someone
 *   rack link          F / C             every rack must take in at least one copy
 *
 * Peer-assisted exchange cannot beat the largest of the last four. It
 * approaches that bound plus a pipeline term: a chunk has to cross about
 * log2(N) hops, each taking chunk / Bd.
 *
 * Production (500 GB, 1,000 hosts, 10 Gbit/s): origin only = 400,000 s = 4.6
 * days; single copy = 400 s; peer bound = 400 s plus well under a second.
 * @module domain/bounds
 */

export interface BoundsInput {
  fileBytes: number
  hosts: number
  originBps: number
  hostDownBps: number
  hostUpBps: number
  /** Per-rack uplink/downlink; omit for a flat network. */
  rackLinkBps?: number
  chunkBytes?: number
}

export type BindingTerm = 'singleCopy' | 'hostDownload' | 'aggregateUpload' | 'rackLink'

export interface Bounds {
  originOnlySeconds: number
  singleCopySeconds: number
  hostDownloadSeconds: number
  aggregateUploadSeconds: number
  rackLinkSeconds: number | null
  /** max(single copy, host download, aggregate upload, rack link). */
  peerLowerBoundSeconds: number
  binding: BindingTerm
  pipelineHops: number
  pipelineSeconds: number
  /** Lower bound + pipeline depth: what a good peer-assisted run should approach. */
  peerEstimateSeconds: number
  /** originOnly / peerLowerBound. */
  speedup: number
}

export function computeBounds(input: BoundsInput): Bounds {
  const { fileBytes: F, hosts: N, originBps: Bo, hostDownBps: Bd, hostUpBps: Bu } = input
  if (F <= 0 || N < 1 || Bo <= 0 || Bd <= 0 || Bu < 0) throw new RangeError('sizes, host count and rates must be positive')
  const originOnlySeconds = (N * F) / Bo
  const singleCopySeconds = F / Bo
  const hostDownloadSeconds = F / Bd
  const aggregateUploadSeconds = (N * F) / (Bo + N * Bu)
  const rackLinkSeconds = input.rackLinkBps && input.rackLinkBps > 0 ? F / input.rackLinkBps : null

  const terms: [BindingTerm, number][] = [
    ['singleCopy', singleCopySeconds],
    ['hostDownload', hostDownloadSeconds],
    ['aggregateUpload', aggregateUploadSeconds],
  ]
  if (rackLinkSeconds !== null) terms.push(['rackLink', rackLinkSeconds])
  const [binding, peerLowerBoundSeconds] = terms.reduce((best, t) => (t[1] > best[1] ? t : best))

  const chunk = input.chunkBytes ?? Math.min(F, 64 * 1024 * 1024)
  const pipelineHops = Math.max(1, Math.ceil(Math.log2(N + 1)))
  const pipelineSeconds = (pipelineHops * chunk) / Bd

  return {
    originOnlySeconds,
    singleCopySeconds,
    hostDownloadSeconds,
    aggregateUploadSeconds,
    rackLinkSeconds,
    peerLowerBoundSeconds,
    binding,
    pipelineHops,
    pipelineSeconds,
    peerEstimateSeconds: peerLowerBoundSeconds + pipelineSeconds,
    speedup: originOnlySeconds / peerLowerBoundSeconds,
  }
}

export const GB = 1e9
export const gbitps = (g: number) => (g * 1e9) / 8

/** The community version of the prompt. */
export const PRODUCTION_EXAMPLE: BoundsInput = {
  fileBytes: 500 * GB,
  hosts: 1000,
  originBps: gbitps(10),
  hostDownBps: gbitps(10),
  hostUpBps: gbitps(10),
  chunkBytes: 64 * 1024 * 1024,
}

export function formatDuration(seconds: number): string {
  if (seconds < 120) return `${seconds.toFixed(1)} s`
  if (seconds < 7200) return `${(seconds / 60).toFixed(1)} min`
  if (seconds < 172_800) return `${(seconds / 3600).toFixed(1)} h`
  return `${(seconds / 86_400).toFixed(2)} days`
}
