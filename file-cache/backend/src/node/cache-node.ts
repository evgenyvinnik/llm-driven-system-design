/**
 * One cache node: authorizes, resolves, fills and streams.
 *
 * Request path, in order:
 * 1. ACL check against the node's snapshot. Denied requests never touch the
 *    index, however hot the file is.
 * 2. Frequency is counted (admission filter input).
 * 3. Resolution, per path:
 *    - a fill in progress for the path → join it (COALESCED), no origin call;
 *    - a complete current version within max-age → HIT;
 *    - otherwise one origin operation per path (single-flight), conditional
 *      on the cached ETag: 304 → REVALIDATED; 200 → a new fill keyed by the
 *      new ETag (MISS for the request that started it, COALESCED for the
 *      rest); an origin failure → STALE if the namespace's stale-if-error
 *      window allows, else an error.
 * 4. Streaming: from the file, or following a fill's verified bytes, with
 *    the reader holding a reference so eviction can't delete it underneath.
 * @module node/cache-node
 */
import { createHash, randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { Request, Response } from 'express'
import { createPolicy, type PolicyName } from '../policy/index.js'
import type { Identity } from '../shared/identity.js'
import { describeError, logger } from '../shared/logger.js'
import { waitDrain } from '../shared/drain.js'
import { BLOCK_SIZE } from '../shared/manifest.js'
import { AccessLog, type AccessRecord, type CacheStatus } from './access-log.js'
import { canRead, type AclProvider, type AclSnapshot, type NamespacePolicy } from './acl.js'
import { Fill } from './fill.js'
import { Journal } from './journal.js'
import { OriginError, stripEtag, type OriginClient } from './origin-client.js'
import { nodePaths, tempPath, type NodePaths } from './paths.js'
import { parseRange } from './range.js'
import { recover, type RecoveryReport } from './recovery.js'
import { Semaphore } from './semaphore.js'
import { NodeStats } from './stats.js'
import { Store, type Entry } from './store.js'

export interface CacheNodeOptions {
  id: string
  dataDir: string
  budgetBytes: number
  highWatermark: number
  lowWatermark: number
  policy: PolicyName
  maxObjectFraction: number
  originConcurrency: number
  origin: OriginClient
  acl: AclProvider
  accessLog?: boolean
  checkpointMs?: number
  evictIntervalMs?: number
}

type Resolution =
  | { kind: 'entry'; entry: Entry; cache: 'HIT' | 'REVALIDATED' | 'STALE'; staleSeconds?: number; originError?: string }
  | { kind: 'fill'; fill: Fill; cache: 'MISS' | 'COALESCED' }

export class ServeError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public cache: CacheStatus = 'ERROR',
    public extra: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

class RetryResolve extends Error {}

interface ActiveReader {
  who: Identity
  ns: string
  res: Response
  rec: AccessRecord
}

const CHUNK = 256 * 1024
export const PATH_RE = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._\-/]+$/
export const NS_RE = /^[a-z0-9][a-z0-9-]{0,62}$/

export function policyHeader(ns: NamespacePolicy): string {
  return `max-age=${ns.maxAgeSeconds}, stale-if-error=${ns.staleIfErrorSeconds}`
}

export class CacheNode {
  readonly paths: NodePaths
  readonly journal: Journal
  readonly stats = new NodeStats()
  readonly accessLog: AccessLog
  readonly fills = new Map<string, Fill>()
  store!: Store
  recovery: RecoveryReport | null = null
  ready = false
  readonly startedAt = Date.now()
  private pathOps = new Map<string, Promise<Resolution>>()
  private readers = new Set<ActiveReader>()
  private sem: Semaphore
  private timers: NodeJS.Timeout[] = []

  constructor(readonly opts: CacheNodeOptions) {
    this.paths = nodePaths(opts.dataDir)
    this.journal = new Journal(this.paths.journal)
    this.accessLog = new AccessLog(opts.accessLog === false ? null : this.paths.accessLog)
    this.sem = new Semaphore(opts.originConcurrency)
  }

  get acl(): AclProvider {
    return this.opts.acl
  }

  async start(): Promise<void> {
    this.recovery = await recover(this.paths)
    const policy = createPolicy(this.opts.policy, {
      capacity: this.opts.budgetBytes,
      maxObjectFraction: this.opts.maxObjectFraction,
      freqKey: (k) => {
        const at = k.lastIndexOf('@')
        return at > 0 ? k.slice(0, at) : k
      },
    })
    this.store = new Store({
      paths: this.paths,
      budgetBytes: this.opts.budgetBytes,
      highWatermark: this.opts.highWatermark,
      lowWatermark: this.opts.lowWatermark,
      policy,
      journal: this.journal,
    })
    this.store.load(this.recovery.entries)
    await this.journal.open()
    await this.journal.compact(this.store.liveRecords())
    this.accessLog.open()
    this.acl.onChange((snap) => this.revokeStreams(snap))
    this.timers.push(setInterval(() => void this.store.checkpoint().catch(() => undefined), this.opts.checkpointMs ?? 5000))
    this.timers.push(setInterval(() => this.store.maybeEvict(), this.opts.evictIntervalMs ?? 2000))
    for (const t of this.timers) t.unref()
    this.ready = true
    const r = this.recovery
    logger.info(
      { node: this.opts.id, entries: r.entries.length, tempFilesRemoved: r.tempFilesRemoved, orphanFilesRemoved: r.orphanFilesRemoved, missingDropped: r.missingDropped },
      'index recovered',
    )
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t)
    await this.store?.checkpoint().catch(() => undefined)
    await this.journal.close()
    await this.accessLog.close()
  }

  /** Handles GET /files/:ns/<path> for an already-authenticated identity. */
  async serve(req: Request, res: Response, who: Identity, ns: string, path: string): Promise<void> {
    const started = Date.now()
    const rec: AccessRecord = {
      ts: started,
      epoch: this.stats.epoch,
      node: this.opts.id,
      user: who.username,
      tenant: who.tenant,
      ns,
      path,
      key: null,
      status: 0,
      cache: 'ERROR',
      admission: null,
      bytes: 0,
      size: null,
      range: typeof req.headers.range === 'string' ? req.headers.range : null,
      durationMs: 0,
      aborted: false,
      staleSeconds: null,
      policy: null,
      detail: null,
    }
    const finish = () => {
      rec.durationMs = Date.now() - started
      rec.status = res.statusCode
      this.accessLog.write(rec)
      this.stats.record(rec)
    }
    res.setHeader('X-Cache-Node', this.opts.id)
    const fail = (err: ServeError) => {
      rec.cache = err.cache
      rec.detail = err.message
      res.setHeader('X-Cache', err.cache)
      res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } })
      finish()
    }

    const snap = this.acl.current()
    if (!this.ready || !snap) return fail(new ServeError(503, 'NOT_READY', 'node is starting or has no ACL snapshot yet'))
    if (!NS_RE.test(ns) || !PATH_RE.test(path)) return fail(new ServeError(400, 'BAD_PATH', 'invalid namespace or path'))
    const nsPolicy = snap.namespaces.get(ns)
    if (!nsPolicy) return fail(new ServeError(404, 'NO_NAMESPACE', `no namespace ${ns}`))
    if (!canRead(snap, who, ns)) return fail(new ServeError(403, 'FORBIDDEN', `${who.username} may not read namespace ${ns}`, 'DENIED'))
    rec.policy = policyHeader(nsPolicy)
    res.setHeader('X-Cache-Policy', rec.policy)

    const pathKey = `${ns}/${path}`
    this.store.policy.recordAccess(pathKey)
    const ifMatch = typeof req.headers['if-match'] === 'string' ? stripEtag(req.headers['if-match']) : null
    for (let attempt = 0; attempt < 3; attempt++) {
      let resolution: Resolution
      try {
        resolution = ifMatch ? this.resolveVersion(pathKey, ifMatch) : await this.resolve(pathKey, ns, path, nsPolicy)
      } catch (err) {
        if (err instanceof ServeError) return fail(err)
        logger.error({ err: describeError(err), pathKey }, 'resolve failed')
        return fail(new ServeError(500, 'INTERNAL', describeError(err)))
      }
      try {
        await this.send(req, res, who, resolution, rec)
        finish()
        return
      } catch (err) {
        if (err instanceof RetryResolve) continue
        if (err instanceof ServeError && !res.headersSent) return fail(err)
        logger.error({ err: describeError(err), pathKey }, 'send failed')
        rec.aborted = true
        if (!res.headersSent) return fail(new ServeError(500, 'INTERNAL', describeError(err)))
        res.destroy()
        finish()
        return
      }
    }
    fail(new ServeError(503, 'BUSY', 'entry kept changing under the request; retry'))
  }

  /** If-Match: a specific version, only if still cached (a mutable origin can't serve old versions). */
  private resolveVersion(pathKey: string, etag: string): Resolution {
    const e = this.store.findByKey(`${pathKey}@${etag}`)
    const f = e && this.fills.get(e.id)
    if (e && e.state === 'filling' && f && f.state === 'running') return { kind: 'fill', fill: f, cache: 'COALESCED' }
    if (e && e.state === 'complete') return { kind: 'entry', entry: e, cache: 'HIT' }
    throw new ServeError(412, 'VERSION_GONE', 'that version is no longer cached')
  }

  private async resolve(pathKey: string, ns: string, path: string, nsPolicy: NamespacePolicy): Promise<Resolution> {
    const filling = this.store.fillingEntry(pathKey)
    const fill = filling && this.fills.get(filling.id)
    if (fill && fill.state === 'running') return { kind: 'fill', fill, cache: 'COALESCED' }
    const entry = this.store.currentEntry(pathKey)
    if (entry && Date.now() - entry.validatedAt < nsPolicy.maxAgeSeconds * 1000) return { kind: 'entry', entry, cache: 'HIT' }
    const pending = this.pathOps.get(pathKey)
    if (pending) {
      const r = await pending
      return r.kind === 'fill' && r.cache === 'MISS' ? { ...r, cache: 'COALESCED' } : r
    }
    const op = this.originOp(pathKey, ns, path, entry ?? null, nsPolicy)
    this.pathOps.set(pathKey, op)
    const cleanup = () => {
      if (this.pathOps.get(pathKey) === op) this.pathOps.delete(pathKey)
    }
    op.then(cleanup, cleanup)
    return op
  }

  private async originOp(pathKey: string, ns: string, path: string, entry: Entry | null, nsPolicy: NamespacePolicy): Promise<Resolution> {
    const release = await this.sem.acquire()
    let res: IncomingMessage
    try {
      res = await this.opts.origin.get(pathKey, entry?.etag)
    } catch (err) {
      release()
      this.stats.originErrors++
      const kind = err instanceof OriginError ? err.kind : 'unreachable'
      return this.staleOrFail(entry, nsPolicy, describeError(err), kind === 'timeout' ? 504 : 502)
    }
    const status = res.statusCode ?? 0
    if (status === 304) {
      release()
      res.resume()
      if (entry && entry.state === 'complete') {
        this.store.touchValidated(entry)
        this.stats.originRevalidations++
        return { kind: 'entry', entry, cache: 'REVALIDATED' }
      }
      throw new ServeError(502, 'ORIGIN_PROTOCOL', 'origin answered 304 to an unconditional request')
    }
    if (status === 404) {
      release()
      res.resume()
      this.store.forgetPath(pathKey)
      throw new ServeError(404, 'NOT_FOUND', `no file ${path} in ${ns}`)
    }
    if (status !== 200) {
      release()
      res.resume()
      this.stats.originErrors++
      return this.staleOrFail(entry, nsPolicy, `origin answered ${status}`, 502)
    }
    const etag = stripEtag(res.headers.etag)
    const size = Number(res.headers['content-length'])
    if (!etag || !Number.isFinite(size) || size < 0) {
      release()
      res.destroy()
      return this.staleOrFail(entry, nsPolicy, 'origin response had no ETag or Content-Length', 502)
    }
    const key = `${pathKey}@${etag}`
    const same = entry && entry.etag === etag ? entry : this.store.findByKey(key)
    if (same && same.state === 'complete') {
      // The origin ignored If-None-Match, or the path went back to a version we still hold.
      release()
      res.destroy()
      this.store.touchValidated(same)
      this.stats.originRevalidations++
      return { kind: 'entry', entry: same, cache: 'REVALIDATED' }
    }
    const sha = typeof res.headers['x-content-sha256'] === 'string' ? res.headers['x-content-sha256'] : null
    return { kind: 'fill', fill: this.startFill(pathKey, ns, path, etag, size, sha, res, release), cache: 'MISS' }
  }

  private staleOrFail(entry: Entry | null, nsPolicy: NamespacePolicy, reason: string, status: number): Resolution {
    if (entry && entry.state === 'complete' && nsPolicy.staleIfErrorSeconds > 0) {
      const staleBy = (Date.now() - entry.validatedAt) / 1000 - nsPolicy.maxAgeSeconds
      if (staleBy <= nsPolicy.staleIfErrorSeconds) return { kind: 'entry', entry, cache: 'STALE', staleSeconds: Math.max(0, Math.round(staleBy)), originError: reason }
    }
    if (entry) this.stats.staleRefused++
    throw new ServeError(status, 'ORIGIN_UNAVAILABLE', reason, 'ERROR', {
      staleAvailable: !!entry,
      policy: policyHeader(nsPolicy),
    })
  }

  private startFill(pathKey: string, ns: string, path: string, etag: string, size: number, sha: string | null, res: IncomingMessage, release: () => void): Fill {
    const key = `${pathKey}@${etag}`
    const id = `${createHash('sha256').update(key).digest('hex').slice(0, 24)}-${randomBytes(4).toString('hex')}`
    const tmp = tempPath(this.paths, id)
    const entry = this.store.createFillEntry({ id, key, ns, path, etag, sha256: sha ?? '', size, tempFile: tmp })
    this.store.admit(entry)
    const fill = new Fill(entry, tmp, sha)
    this.fills.set(id, fill)
    this.stats.originBodyFetches++
    const manifest = sha && size > BLOCK_SIZE ? this.opts.origin.manifest(sha) : Promise.resolve(null)
    void fill.run(res, manifest, {
      onBytes: (n) => {
        this.stats.originBytes += n
      },
      commit: (f) => this.store.commit(f.entry),
      failed: (f, err) => {
        this.store.failFill(f.entry)
        logger.warn({ node: this.opts.id, key, err: err.message }, 'fill failed; waiters cut off')
      },
      done: () => {
        release()
        this.fills.delete(id)
        this.stats.fillFinished(fill.summary())
      },
    })
    return fill
  }

  private async send(req: Request, res: Response, who: Identity, r: Resolution, rec: AccessRecord): Promise<void> {
    const entry = r.kind === 'fill' ? r.fill.entry : r.entry
    if (!this.store.acquire(entry)) throw new RetryResolve()
    const fill = r.kind === 'fill' ? r.fill : null
    const reader: ActiveReader = { who, ns: entry.ns, res, rec }
    try {
      if (fill) {
        fill.readers++
        if (r.cache === 'COALESCED') {
          fill.coalesced++
          this.stats.coalescedWaiters++
        }
      } else this.store.onHit(entry)
      rec.key = entry.key
      rec.size = entry.size
      rec.cache = r.cache
      rec.admission = entry.admitted ? 'admitted' : 'bypass'
      res.setHeader('X-Cache', r.cache)
      res.setHeader('X-Cache-Key', entry.key)
      res.setHeader('X-Cache-Admission', rec.admission)
      res.setHeader('ETag', `"${entry.etag}"`)
      res.setHeader('Accept-Ranges', 'bytes')
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Age', String(Math.max(0, Math.floor((Date.now() - entry.validatedAt) / 1000))))
      if (entry.sha256) res.setHeader('X-Content-Sha256', entry.sha256)
      if (r.kind === 'entry' && r.cache === 'STALE') {
        rec.staleSeconds = r.staleSeconds ?? 0
        rec.detail = r.originError ?? null
        res.setHeader('X-Cache-Stale-Seconds', String(rec.staleSeconds))
        res.setHeader('Warning', '111 - "Revalidation Failed"')
        res.setHeader('X-Origin-Error', (r.originError ?? 'origin error').slice(0, 200))
      }
      const inm = req.headers['if-none-match']
      if (typeof inm === 'string' && inm.split(',').map(stripEtag).includes(entry.etag)) {
        res.status(304).end()
        return
      }
      const range = parseRange(req.headers.range, entry.size)
      if (range === 'unsatisfiable') {
        res.setHeader('Content-Range', `bytes */${entry.size}`)
        res.status(416).end()
        return
      }
      const start = range ? range.start : 0
      const end = range ? range.end : entry.size - 1
      if (fill) {
        // Hold the response until the fill has verified bytes for this reader (or failed): a fill
        // that fails before then gives its waiters a clean error, not a truncated 200.
        const outcome = await waitReadable(fill, start, end, res)
        if (outcome === 'gone') {
          rec.aborted = true
          return
        }
        if (outcome === 'failed') throw new ServeError(502, 'FILL_FAILED', `origin download failed: ${fill.error?.message ?? 'unknown'}`)
      }
      if (range) {
        res.status(206)
        res.setHeader('Content-Range', `bytes ${start}-${end}/${entry.size}`)
      } else res.status(200)
      res.setHeader('Content-Length', String(Math.max(0, end - start + 1)))
      this.readers.add(reader)
      await this.pump(res, entry, fill, start, end, rec)
    } finally {
      this.readers.delete(reader)
      if (fill) fill.readers--
      this.store.release(entry)
    }
  }

  /** Streams [start, end] from the entry's file, following the fill's verified bytes while it runs. */
  private async pump(res: Response, entry: Entry, fill: Fill | null, start: number, end: number, rec: AccessRecord): Promise<void> {
    if (end < start) {
      res.end()
      return
    }
    let gone = false
    const closed = new Promise<void>((resolve) =>
      res.once('close', () => {
        gone = true
        resolve()
      }),
    )
    const fh = await openFollowing(entry)
    let pos = start
    try {
      while (pos <= end) {
        if (gone || res.destroyed) {
          rec.aborted = true
          return
        }
        if (fill && fill.state === 'failed') {
          rec.aborted = true
          rec.detail = `fill failed: ${fill.error?.message ?? 'unknown'}`
          res.destroy()
          return
        }
        const available = fill && fill.state !== 'committed' ? fill.readableBytes : entry.size
        if (pos < available) {
          const n = Math.min(CHUNK, available - pos, end + 1 - pos)
          const buf = Buffer.allocUnsafe(n)
          const { bytesRead } = await fh.read(buf, 0, n, pos)
          if (bytesRead <= 0) throw new Error(`unexpected end of file at ${pos}`)
          pos += bytesRead
          rec.bytes += bytesRead
          if (!res.write(buf.subarray(0, bytesRead))) await waitDrain(res)
        } else if (fill) {
          await Promise.race([fill.changed(), closed])
        } else throw new Error('file shorter than its entry')
      }
      res.end()
    } finally {
      await fh.close().catch(() => undefined)
    }
  }

  /** On every ACL change, cut off streams whose reader just lost access. */
  private revokeStreams(snap: AclSnapshot): void {
    for (const r of this.readers) {
      if (canRead(snap, r.who, r.ns)) continue
      r.rec.detail = 'access revoked mid-stream'
      r.rec.aborted = true
      this.stats.revokedStreams++
      r.res.destroy()
    }
  }

  // ---- admin and introspection -------------------------------------------

  entry(id: string): Entry | undefined {
    return this.store.entries.get(id)
  }

  evict(id: string): boolean {
    const e = this.store.entries.get(id)
    return !!e && this.store.evict(e, 'manual')
  }

  pin(id: string, pinned: boolean): boolean {
    const e = this.store.entries.get(id)
    return !!e && this.store.setPinned(e, pinned)
  }

  entryDtos(filter: { ns?: string; state?: string; limit?: number } = {}) {
    const out = []
    for (const e of this.store.entries.values()) {
      if (filter.ns && e.ns !== filter.ns) continue
      const state = e.state === 'complete' && !e.admitted ? 'transient' : e.state
      if (filter.state && state !== filter.state) continue
      const fill = this.fills.get(e.id)
      out.push({
        id: e.id,
        node: this.opts.id,
        key: e.key,
        ns: e.ns,
        path: e.path,
        etag: e.etag,
        sha256: e.sha256,
        size: e.size,
        state,
        admitted: e.admitted,
        pinned: e.pinned,
        superseded: e.superseded,
        refCount: e.refCount,
        hits: e.hits,
        createdAt: e.createdAt,
        lastAccess: e.lastAccess,
        validatedAt: e.validatedAt,
        evictReason: e.evictReason ?? null,
        segment: this.store.policy.segmentOf(e.key),
        frequency: this.store.policy.frequency(e.key),
        fill: fill ? { bytesWritten: fill.bytesWritten, verifiedBytes: fill.verifiedBytes, readers: fill.readers, coalesced: fill.coalesced } : null,
      })
    }
    out.sort((a, b) => b.lastAccess - a.lastAccess)
    return out.slice(0, filter.limit ?? 2000)
  }

  statsDto() {
    const s = this.store
    let complete = 0
    let pinned = 0
    let pinnedBytes = 0
    let evicting = 0
    for (const e of s.entries.values()) {
      if (e.state === 'complete' && e.admitted) complete++
      if (e.pinned) {
        pinned++
        pinnedBytes += e.size
      }
      if (e.state === 'evicting') evicting++
    }
    const acl = this.acl.current()
    const { entries: _entries, ...recovery } = this.recovery ?? { entries: [] }
    return {
      node: {
        id: this.opts.id,
        policy: this.opts.policy,
        ready: this.ready,
        startedAt: this.startedAt,
        budgetBytes: this.opts.budgetBytes,
        highBytes: s.highBytes,
        lowBytes: s.lowBytes,
      },
      epoch: this.stats.epoch,
      since: this.stats.since,
      disk: {
        usedBytes: s.usedBytes,
        managedBytes: s.managedBytes,
        residentBytes: s.residentBytes,
        fillingBytes: s.fillingBytes,
        pendingFreeBytes: s.pendingFreeBytes,
        transientBytes: s.transientBytes,
        entries: complete,
        evictingEntries: evicting,
        pinnedEntries: pinned,
        pinnedBytes,
      },
      ratios: this.stats.ratios(),
      requests: this.stats.requests,
      bytes: this.stats.bytes,
      origin: {
        bodyFetches: this.stats.originBodyFetches,
        bytes: this.stats.originBytes,
        revalidations: this.stats.originRevalidations,
        errors: this.stats.originErrors,
        activeDownloads: this.sem.active,
        queuedDownloads: this.sem.queued,
        concurrencyLimit: this.sem.limit,
      },
      fills: {
        inFlight: [...this.fills.values()].filter((f) => f.state === 'running').map((f) => f.summary()),
        committed: this.stats.fillsCommitted,
        failed: this.stats.fillsFailed,
        coalescedWaiters: this.stats.coalescedWaiters,
        recent: this.stats.recentFills,
      },
      evictions: s.evictions,
      evictedBytes: s.evictedBytes,
      admission: { rejected: s.admissionRejected, rejectedBytes: s.admissionRejectedBytes },
      stale: { served: this.stats.requests.STALE, refused: this.stats.staleRefused },
      revokedStreams: this.stats.revokedStreams,
      abortedResponses: this.stats.abortedResponses,
      activeReaders: this.readers.size,
      acl: acl ? { version: acl.version, loadedAt: acl.loadedAt } : null,
      recovery,
    }
  }

  resetStats(): number {
    this.stats.reset()
    this.accessLog.epoch = this.stats.epoch
    return this.stats.epoch
  }
}

async function waitReadable(fill: Fill, start: number, end: number, res: Response): Promise<'ready' | 'failed' | 'gone'> {
  let gone = res.destroyed
  const onClose = () => {
    gone = true
  }
  res.once('close', onClose)
  try {
    while (!gone) {
      if (fill.state === 'failed') return 'failed'
      if (fill.state === 'committed' || fill.readableBytes > start || end < start) return 'ready'
      await Promise.race([fill.changed(), new Promise((r) => setTimeout(r, 250))])
    }
    return 'gone'
  } finally {
    res.off('close', onClose)
  }
}

/** Opens the entry's current file; retries if a commit renamed it between the lookup and the open. */
async function openFollowing(entry: Entry): Promise<fsp.FileHandle> {
  let lastErr: unknown
  for (let i = 0; i < 5; i++) {
    try {
      return await fsp.open(entry.file, 'r')
    } catch (err) {
      lastErr = err
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  throw lastErr
}
