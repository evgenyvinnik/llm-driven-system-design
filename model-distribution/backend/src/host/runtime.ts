/**
 * One simulated host: its disk, its two token buckets (distribution download
 * and upload, both at the distribution cap), the downloads it is running, the
 * chunks it serves to peers, its activation state and its serving load.
 *
 * The host trusts nothing it is sent. A manifest must verify against the
 * pinned release key before anything is fetched; every chunk must match the
 * manifest hash before its bit is set; and it refuses to activate a version
 * that isn't staged, whoever asks.
 * @module host/runtime
 */
import { randomUUID } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { ActivationError, checkActivatable, chooseEvictions, type VersionState } from '../domain/activation.js'
import type { Bitmap } from '../domain/bitmap.js'
import { verifySignedManifest, type SignedManifest } from '../domain/manifest.js'
import { RateMeter, sleepUntil, TokenBucket } from '../domain/token-bucket.js'
import { getLinkRateBps, keys, reserveLink } from '../shared/cache.js'
import { config, MiB } from '../shared/config.js'
import { fleetJson } from '../shared/http.js'
import { logger } from '../shared/logger.js'
import { bytesTransferred, manifestVerifications } from '../shared/metrics.js'
import { Download } from './downloader.js'
import { ServingModel } from './serving.js'
import { HostStore, type DistCounters, type VersionRecord } from './store.js'

export interface DesiredDistribution {
  id: string
  version: string
  kind: 'release' | 'experiment'
  /** A completed release offered to hosts that missed it; never worth evicting anything for. */
  catchUp?: boolean
}

export interface TransferReport {
  id: string
  source: string
  sourceRack: string
  bytes: number
  startedAt: number
  finishedAt: number
  outcome: 'ok' | 'corrupt' | 'error'
  reason?: string
}

export interface HaveMessage {
  hostId: string
  seq: number
  distributionId: string
  version: string
  chunk: number
  lost?: boolean
  transfer?: TransferReport
}

export interface ChunkReport {
  hostId: string
  distributionId: string
  chunk: number
  source: string
  reason: string
  transfer: TransferReport
}

export class HttpStatusError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

export interface HostOptions {
  id: string
  rack: string
  port: number
  root: string
  trustedKeys: Record<string, KeyObject>
}

export class HostRuntime {
  readonly id: string
  readonly rack: string
  readonly url: string
  readonly store: HostStore
  readonly down: TokenBucket
  readonly up: TokenBucket
  readonly meters = {
    down: new RateMeter(),
    up: new RateMeter(),
    origin: new RateMeter(),
    sameRack: new RateMeter(),
    crossRack: new RateMeter(),
    crossUp: new RateMeter(),
  }
  readonly serving: ServingModel
  readonly bitmaps = new Map<string, Bitmap>()
  readonly downloads = new Map<string, Download>()
  readonly startedAt = Date.now()
  readonly trustedKeys: Record<string, KeyObject>
  corruptTransit = 0
  restartingUntil = 0
  private seq = 0
  private haveQueue: HaveMessage[] = []
  private eventQueue: { kind: string; detail: Record<string, unknown> }[] = []
  private reportQueue: ChunkReport[] = []
  private linkRate = { bps: config.net.rackLinkMiBps * MiB, at: 0 }
  private checkedDistributions = new Set<string>()
  private heartbeatSoon: (() => void) | null = null

  constructor(opts: HostOptions) {
    this.id = opts.id
    this.rack = opts.rack
    this.url = `http://localhost:${opts.port}`
    this.trustedKeys = opts.trustedKeys
    this.store = new HostStore(opts.root, opts.id)
    const cap = (this.store.state as { capMiBps?: number }).capMiBps ?? config.net.hostCapMiBps
    this.down = new TokenBucket(cap * MiB)
    this.up = new TokenBucket(cap * MiB)
    const hostNo = Number.parseInt(opts.id.slice(1), 10) || 1
    this.serving = new ServingModel(config.net.servingMiBps * MiB, hostNo * 1.7)
    for (const rec of Object.values(this.store.state.versions)) {
      if (rec.state !== 'evicted' && rec.state !== 'rejected') this.bitmaps.set(rec.version, this.store.loadBitmap(rec.version, rec.chunkCount))
    }
  }

  get state() {
    return this.store.state
  }

  get capMiBps(): number {
    return this.up.rate / MiB
  }

  get slowed(): boolean {
    return !!(this.store.state as { slowed?: boolean }).slowed
  }

  nextSeq(): number {
    return ++this.seq
  }

  setCap(mibps: number, slowed = false): void {
    this.down.setRate(mibps * MiB)
    this.up.setRate(mibps * MiB)
    Object.assign(this.store.state, { capMiBps: mibps, slowed })
    this.store.saveState()
  }

  counters(distributionId: string): DistCounters | undefined {
    return this.store.state.counters[distributionId]
  }

  versionState(version: string): VersionState | undefined {
    return this.store.state.versions[version]?.state
  }

  /** Called with the tracker's desired distributions on every heartbeat. Idempotent. */
  async reconcile(desired: DesiredDistribution[]): Promise<void> {
    // A cancelled or finished-elsewhere distribution: stop fetching (verified chunks stay for a later resume).
    const wanted = new Set(desired.map((d) => d.version))
    for (const [version, dl] of this.downloads) {
      if (!wanted.has(version)) {
        dl.stop()
        this.downloads.delete(version)
      }
    }
    for (const d of desired) {
      if (this.downloads.has(d.version) || this.store.state.rejectedDistributions[d.id]) continue
      const rec = this.store.state.versions[d.version]
      const bitmap = this.bitmaps.get(d.version)
      const complete = rec && rec.state !== 'evicted' && rec.state !== 'rejected' && bitmap?.isComplete()
      if (complete && this.checkedDistributions.has(d.id)) continue
      try {
        const env = await fleetJson<SignedManifest>(`${config.trackerUrl}/v1/manifest/${d.id}`, { timeoutMs: 3000 })
        const verdict = this.checkManifest(d, env)
        this.checkedDistributions.add(d.id)
        if (!verdict) continue
        if (!complete) this.startDownload(d, env, desired.filter((x) => !x.catchUp).map((x) => x.version))
      } catch (err) {
        logger.debug({ err: (err as Error).message, distribution: d.id }, 'manifest fetch failed; will retry')
      }
    }
  }

  /** Signature first; nothing is fetched for a manifest that fails. */
  private checkManifest(d: DesiredDistribution, env: SignedManifest): boolean {
    const result = verifySignedManifest(env, this.trustedKeys)
    manifestVerifications.inc({ result: result.ok ? 'ok' : result.reason })
    let reason: string | null = result.ok ? null : result.reason
    const existing = this.store.state.versions[d.version]
    if (!reason && env.manifest.version !== d.version) reason = 'version_mismatch'
    if (!reason && existing?.manifest && existing.state !== 'evicted' && existing.manifest.manifest.rootHash !== env.manifest.rootHash) {
      reason = 'version_content_conflict'
    }
    if (!reason) return true
    this.store.state.rejectedDistributions[d.id] = reason
    if (!existing || existing.state === 'evicted' || existing.state === 'rejected') {
      this.store.state.versions[d.version] = {
        version: d.version,
        state: 'rejected',
        distributionId: d.id,
        chunkCount: 0,
        chunkSize: 0,
        fileSize: 0,
        manifest: null,
        touchedAt: Date.now(),
        rejectedReason: reason,
      }
    }
    this.store.saveState()
    this.queueEvent('manifest_rejected', { distributionId: d.id, version: d.version, reason })
    logger.warn({ distribution: d.id, reason }, 'manifest rejected before any fetch')
    return false
  }

  private startDownload(d: DesiredDistribution, env: SignedManifest, pinned: string[]): void {
    const m = env.manifest
    const s = this.store.state
    let rec: VersionRecord | undefined = s.versions[m.version]
    if (!rec || rec.state === 'evicted' || rec.state === 'rejected') {
      const present = Object.values(s.versions).map((v) => ({ version: v.version, state: v.state, touchedAt: v.touchedAt }))
      const evictions = chooseEvictions(present, { current: s.current, previous: s.previous, incoming: m.version, pinned }, config.host.maxVersions)
      if (d.catchUp && evictions.length > 0) return // catching up is not worth losing anything on disk
      for (const v of evictions) {
        this.downloads.get(v)?.stop()
        this.store.evict(v)
        this.bitmaps.delete(v)
        this.queueEvent('version_evicted', { version: v, for: m.version })
      }
      rec = { version: m.version, state: 'downloading', distributionId: d.id, chunkCount: m.chunkCount, chunkSize: m.chunkSize, fileSize: m.fileSize, manifest: env, touchedAt: Date.now() }
      s.versions[m.version] = rec
    }
    rec.distributionId = d.id
    rec.manifest = env
    rec.chunkCount = m.chunkCount
    rec.chunkSize = m.chunkSize
    rec.fileSize = m.fileSize
    this.store.prepare(m.version)
    const bitmap = this.store.loadBitmap(m.version, m.chunkCount)
    this.bitmaps.set(m.version, bitmap)
    if ((rec.state === 'verified' || rec.state === 'staged') && !bitmap.isComplete()) rec.state = 'downloading'
    const existing = s.counters[d.id]
    s.counters[d.id] = existing
      ? { ...existing, resumedChunks: bitmap.count() }
      : { distributionId: d.id, version: m.version, startedAt: Date.now(), completedAt: null, bytesFromOrigin: 0, bytesSameRack: 0, bytesCrossRack: 0, bytesUploaded: 0, chunksFetched: 0, corruptRejected: 0, resumedChunks: bitmap.count() }
    this.store.saveState()
    if (bitmap.count() > 0 && !bitmap.isComplete()) this.queueEvent('download_resumed', { distributionId: d.id, version: m.version, verifiedOnDisk: bitmap.count(), of: m.chunkCount })
    const download = new Download(this, d.id, env.manifest, bitmap)
    this.downloads.set(m.version, download)
    void download.run().finally(() => {
      if (this.downloads.get(m.version) === download) this.downloads.delete(m.version)
    })
  }

  /** Every chunk verified: the version is complete on this host. */
  markVerified(distributionId: string, version: string): void {
    const rec = this.store.state.versions[version]
    if (!rec) return
    if (rec.state === 'downloading') rec.state = 'verified'
    rec.verifiedAt = Date.now()
    const c = this.store.state.counters[distributionId]
    if (c && !c.completedAt) c.completedAt = Date.now()
    this.store.saveState()
    this.heartbeatSoon?.()
  }

  onHeartbeatRequest(fn: () => void): void {
    this.heartbeatSoon = fn
  }

  /** Serves a chunk to a peer through this host's upload cap and, across racks, the shared rack links. */
  async serveChunk(version: string, index: number, peer: { rack: string | null; distributionId: string | null }): Promise<Buffer> {
    const rec = this.store.state.versions[version]
    if (!rec || !this.bitmaps.get(version)?.has(index)) throw new HttpStatusError(404, 'CHUNK_NOT_HERE', `no verified chunk ${index} of ${version}`)
    const size = rec.manifest?.manifest.chunks[index]?.size ?? rec.chunkSize
    const readyAt = [this.up.reserve(size)]
    const cross = !!peer.rack && peer.rack !== this.rack
    if (cross) {
      const rate = await this.rackLinkBps()
      const waits = await Promise.all([reserveLink(keys.link(this.rack, 'up'), size, rate), reserveLink(keys.link(peer.rack!, 'down'), size, rate)])
      readyAt.push(Date.now() + Math.max(...waits))
    }
    let data = await this.store.readChunk(version, index)
    await sleepUntil(Math.max(...readyAt))
    if (this.corruptTransit > 0) {
      this.corruptTransit--
      data = Buffer.from(data)
      data[0] ^= 0xff
      this.queueEvent('chaos_corrupt_in_transit', { version, chunk: index, toRack: peer.rack })
    }
    this.meters.up.add(size)
    if (cross) this.meters.crossUp.add(size)
    bytesTransferred.inc({ direction: 'up', source: cross ? 'cross_rack' : 'same_rack' }, size)
    const c = peer.distributionId ? this.store.state.counters[peer.distributionId] : undefined
    if (c) c.bytesUploaded += size
    return data
  }

  private async rackLinkBps(): Promise<number> {
    if (Date.now() - this.linkRate.at > 2000) {
      this.linkRate = { bps: await getLinkRateBps(config.net.rackLinkMiBps), at: Date.now() }
    }
    return this.linkRate.bps
  }

  /** Full re-hash from disk, then staged. Corruption found here sends the version back to downloading. */
  async stage(version: string): Promise<VersionState> {
    const rec = this.store.state.versions[version]
    if (!rec || !rec.manifest) throw new ActivationError('UNKNOWN_VERSION', `${version} is not on this host`)
    if (rec.state === 'staged' || rec.state === 'active') return rec.state
    if (rec.state !== 'verified') throw new ActivationError('NOT_VERIFIED', `${version} is ${rec.state}; only a verified version can be staged`)
    const bad = await this.store.rehash(version, rec.manifest.manifest)
    if (bad.length > 0) {
      this.dropChunks(version, bad, 'staging re-hash')
      throw new HttpStatusError(409, 'CORRUPT_ON_DISK', `${bad.length} chunk(s) failed the re-hash; re-fetching them`)
    }
    rec.state = 'staged'
    rec.stagedAt = Date.now()
    this.store.saveState()
    return 'staged'
  }

  /** Clears bad chunks from the bitmap and lets the next reconcile re-fetch them. */
  dropChunks(version: string, chunks: number[], why: string): void {
    const rec = this.store.state.versions[version]
    const bitmap = this.bitmaps.get(version)
    if (!rec || !bitmap) return
    for (const c of chunks) bitmap.clear(c)
    this.store.persistBitmap(version, bitmap)
    if (rec.state === 'verified' || rec.state === 'staged') rec.state = 'downloading'
    this.store.saveState()
    this.checkedDistributions.clear()
    for (const c of chunks) this.queueHave({ hostId: this.id, seq: this.nextSeq(), distributionId: rec.distributionId ?? '', version, chunk: c, lost: true })
    this.queueEvent('corrupt_on_disk', { distributionId: rec.distributionId, version, chunks, why })
  }

  /** The tracker asks after a peer reported a bad chunk from us. */
  async reverify(version: string, chunk: number): Promise<void> {
    const rec = this.store.state.versions[version]
    if (!rec?.manifest || !this.bitmaps.get(version)?.has(chunk)) return
    const bad = await this.store.rehash(version, { ...rec.manifest.manifest, chunks: [rec.manifest.manifest.chunks[chunk]] })
    if (bad.length > 0) this.dropChunks(version, bad, 'peer report')
  }

  /** The tracker banned us for serving bad data: re-hash our whole copy and drop what's bad. */
  async scrub(version: string): Promise<number[]> {
    const rec = this.store.state.versions[version]
    const bitmap = this.bitmaps.get(version)
    if (!rec?.manifest || !bitmap) return []
    const present = new Set(bitmap.indices())
    const bad = (await this.store.rehash(version, rec.manifest.manifest)).filter((c) => present.has(c))
    if (bad.length > 0) this.dropChunks(version, bad, 'scrub after ban')
    this.queueEvent('scrubbed', { version, bad })
    return bad
  }

  /** Atomic switch to a staged version (or to nothing). Idempotent. */
  activate(version: string | null): { current: string | null; previous: string | null; availableAt: number } {
    const s = this.store.state
    if (version === s.current) return { current: s.current, previous: s.previous, availableAt: Math.max(Date.now(), this.restartingUntil) }
    if (version !== null) checkActivatable(s.versions[version]?.state)
    const prev = s.current
    if (prev && s.versions[prev]?.state === 'active') s.versions[prev].state = 'staged'
    if (version) {
      s.versions[version].state = 'active'
      s.versions[version].touchedAt = Date.now()
    }
    s.previous = prev
    s.current = version
    this.restartingUntil = Date.now() + config.host.restartMs
    this.store.saveState()
    this.queueEvent('host_activated', { version, previous: prev })
    return { current: s.current, previous: s.previous, availableAt: this.restartingUntil }
  }

  purge(version: string): boolean {
    const s = this.store.state
    if (version === s.current || version === s.previous) return false
    this.downloads.get(version)?.stop()
    this.downloads.delete(version)
    this.bitmaps.delete(version)
    this.store.purge(version)
    this.checkedDistributions.clear()
    this.store.saveState()
    return true
  }

  servingInputs() {
    const s = this.store.state
    const fault = s.current ? (s.versions[s.current]?.manifest?.manifest.metadata.healthFault?.errorRate ?? 0) : 0
    return {
      distributionUpBps: this.meters.up.rate(),
      nicBps: config.net.hostNicMiBps * MiB,
      available: Date.now() >= this.restartingUntil,
      faultErrorRate: fault,
      hasVersion: !!s.current,
    }
  }

  health() {
    const inputs = this.servingInputs()
    const now = this.serving.evaluate(inputs)
    return {
      hostId: this.id,
      version: this.store.state.current,
      previous: this.store.state.previous,
      available: inputs.available,
      healthy: inputs.available && now.errorRate < config.host.healthErrorRate,
      errorRate: now.errorRate,
      latencyMs: now.latencyMs,
      satisfaction: now.satisfaction,
    }
  }

  queueHave(msg: HaveMessage): void {
    this.haveQueue.push(msg)
  }

  queueEvent(kind: string, detail: Record<string, unknown>): void {
    this.eventQueue.push({ kind, detail })
    if (this.eventQueue.length > 200) this.eventQueue.shift()
  }

  takeHaves(max = 200): HaveMessage[] {
    return this.haveQueue.splice(0, max)
  }

  requeueHaves(msgs: HaveMessage[]): void {
    this.haveQueue.unshift(...msgs)
    if (this.haveQueue.length > 5000) this.haveQueue.length = 5000
  }

  queueReport(r: ChunkReport): void {
    this.reportQueue.push(r)
    if (this.reportQueue.length > 1000) this.reportQueue.shift()
  }

  takeReports(): ChunkReport[] {
    return this.reportQueue.splice(0)
  }

  requeueReports(reports: ChunkReport[]): void {
    this.reportQueue.unshift(...reports)
  }

  takeEvents(): { kind: string; detail: Record<string, unknown> }[] {
    return this.eventQueue.splice(0)
  }

  requeueEvents(events: { kind: string; detail: Record<string, unknown> }[]): void {
    this.eventQueue.unshift(...events)
  }

  newTransferId(): string {
    return randomUUID()
  }
}
