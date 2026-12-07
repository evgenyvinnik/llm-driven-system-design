/**
 * One version's download on one host. It keeps HOST_PARALLEL chunk fetches in
 * flight, asks the tracker for the next assignments, and for every chunk:
 * reserve a download slot, fetch from the assigned source, verify the hash
 * against the signed manifest, then commit (file, bit, bitmap) and tell the
 * tracker. A bad hash is reported, the source is avoided for that chunk, and
 * the chunk goes back into the pool to be fetched from someone else.
 * @module host/downloader
 */
import type { Bitmap } from '../domain/bitmap.js'
import { verifyChunk, type Manifest } from '../domain/manifest.js'
import { sleepUntil } from '../domain/token-bucket.js'
import { config } from '../shared/config.js'
import { fleetJson, sleep } from '../shared/http.js'
import { logger } from '../shared/logger.js'
import { bytesTransferred, chunkTransfers } from '../shared/metrics.js'
import type { HostRuntime, TransferReport } from './runtime.js'

interface AssignedChunk {
  chunk: number
  source: string
  url: string
  rack: string
}

interface AssignResponse {
  assignments: AssignedChunk[]
  retryAfterMs?: number
}

async function fetchChunk(url: string, headers: Record<string, string>): Promise<Buffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.host.fetchTimeoutMs)
  try {
    const res = await fetch(url, { headers: { 'x-fleet-token': config.fleetToken, ...headers }, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  } finally {
    clearTimeout(timer)
  }
}

export class Download {
  private inflight = new Set<number>()
  /** chunk → source → until (ms): sources not to use again for that chunk for a while. */
  private exclude = new Map<number, Map<string, number>>()
  private stopped = false
  private wake: (() => void) | null = null

  constructor(
    private readonly host: HostRuntime,
    readonly distributionId: string,
    private readonly manifest: Manifest,
    private readonly bitmap: Bitmap,
  ) {}

  stop(): void {
    this.stopped = true
    this.wake?.()
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        resolve()
      }
      this.wake = done
    })
  }

  private excludeList(): { chunk: number; sources: string[] }[] {
    const now = Date.now()
    const out: { chunk: number; sources: string[] }[] = []
    for (const [chunk, sources] of this.exclude) {
      const live = [...sources].filter(([, until]) => until > now).map(([s]) => s)
      if (live.length > 0) out.push({ chunk, sources: live })
      else this.exclude.delete(chunk)
    }
    return out
  }

  private avoid(chunk: number, source: string, ms: number): void {
    const m = this.exclude.get(chunk) ?? new Map<string, number>()
    m.set(source, Date.now() + ms)
    this.exclude.set(chunk, m)
  }

  async run(): Promise<void> {
    let backoff = 200
    while (!this.stopped && !this.bitmap.isComplete()) {
      const want = config.host.parallel - this.inflight.size
      if (want <= 0) {
        await this.pause(1000)
        continue
      }
      let res: AssignResponse
      try {
        res = await fleetJson<AssignResponse>(`${config.trackerUrl}/v1/assign`, {
          body: { hostId: this.host.id, distributionId: this.distributionId, want, inflight: [...this.inflight], exclude: this.excludeList() },
          timeoutMs: 3000,
        })
        backoff = 200
      } catch {
        // Tracker down or restarting: in-flight fetches finish; new work waits for it to come back.
        await sleep(backoff)
        backoff = Math.min(2000, backoff * 2)
        continue
      }
      let started = 0
      for (const a of res.assignments) {
        // The tracker's view lags our have-messages by up to one batch, so it can offer what we already hold.
        if (this.inflight.has(a.chunk) || this.bitmap.has(a.chunk)) continue
        started++
        this.inflight.add(a.chunk)
        void this.fetchOne(a).finally(() => {
          this.inflight.delete(a.chunk)
          this.wake?.()
        })
      }
      if (started === 0) await this.pause(res.retryAfterMs || 250)
    }
    while (this.inflight.size > 0) await this.pause(100)
    if (this.stopped || !this.bitmap.isComplete()) return
    // Every chunk matched its hash on arrival; one scrub of the whole copy from disk catches
    // anything that rotted (or was tampered with) after it was written, before we claim "verified".
    const bad = await this.host.store.rehash(this.manifest.version, this.manifest)
    if (bad.length > 0) {
      this.host.dropChunks(this.manifest.version, bad, 'completion scrub')
      return // the next reconcile restarts this download for the dropped chunks
    }
    this.host.markVerified(this.distributionId, this.manifest.version)
  }

  private async fetchOne(a: AssignedChunk): Promise<void> {
    const entry = this.manifest.chunks[a.chunk]
    const version = this.manifest.version
    const sourceClass = a.source === 'origin' ? 'origin' : a.rack === this.host.rack ? 'same_rack' : 'cross_rack'
    const startedAt = Date.now()
    const downReady = this.host.down.reserve(entry.size)
    const transfer = (outcome: TransferReport['outcome'], reason?: string): TransferReport => ({
      id: this.host.newTransferId(),
      source: a.source,
      sourceRack: a.rack,
      bytes: entry.size,
      startedAt,
      finishedAt: Date.now(),
      outcome,
      reason,
    })
    let data: Buffer
    try {
      data = await fetchChunk(`${a.url}/v1/chunks/${encodeURIComponent(version)}/${a.chunk}`, {
        'x-requester': this.host.id,
        'x-requester-rack': this.host.rack,
        'x-distribution-id': this.distributionId,
      })
    } catch (err) {
      this.avoid(a.chunk, a.source, 4000)
      chunkTransfers.inc({ source: sourceClass, outcome: 'error' })
      this.host.queueReport({ hostId: this.host.id, distributionId: this.distributionId, chunk: a.chunk, source: a.source, reason: 'unavailable', transfer: transfer('error', (err as Error).message) })
      return
    }
    await sleepUntil(downReady)
    const check = verifyChunk(this.manifest, a.chunk, data)
    const counters = this.host.counters(this.distributionId)
    if (!check.ok) {
      if (counters) counters.corruptRejected++
      this.avoid(a.chunk, a.source, 60_000)
      chunkTransfers.inc({ source: sourceClass, outcome: 'corrupt' })
      this.host.queueReport({ hostId: this.host.id, distributionId: this.distributionId, chunk: a.chunk, source: a.source, reason: check.reason, transfer: transfer('corrupt', check.reason) })
      this.host.queueEvent('corrupt_chunk_rejected', { distributionId: this.distributionId, version, chunk: a.chunk, source: a.source, reason: check.reason })
      logger.warn({ chunk: a.chunk, source: a.source, reason: check.reason }, 'rejected corrupt chunk; will fetch it from another source')
      return
    }
    if (this.stopped) return
    await this.host.store.writeChunk(version, a.chunk, data)
    this.bitmap.set(a.chunk)
    this.host.store.persistBitmap(version, this.bitmap)
    chunkTransfers.inc({ source: sourceClass, outcome: 'ok' })
    bytesTransferred.inc({ direction: 'down', source: sourceClass }, entry.size)
    this.host.meters.down.add(entry.size)
    if (sourceClass === 'origin') this.host.meters.origin.add(entry.size)
    else if (sourceClass === 'same_rack') this.host.meters.sameRack.add(entry.size)
    else this.host.meters.crossRack.add(entry.size)
    if (counters) {
      counters.chunksFetched++
      if (sourceClass === 'origin') counters.bytesFromOrigin += entry.size
      else if (sourceClass === 'same_rack') counters.bytesSameRack += entry.size
      else counters.bytesCrossRack += entry.size
    }
    this.host.queueHave({ hostId: this.host.id, seq: this.host.nextSeq(), distributionId: this.distributionId, version, chunk: a.chunk, transfer: transfer('ok') })
  }
}
