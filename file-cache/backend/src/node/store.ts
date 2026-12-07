/**
 * The node's index and byte accounting.
 *
 * An entry is one version of one file: key `namespace/path@etag`. Its state
 * moves `filling → complete → evicting → (freed)`, or `filling → failed`.
 * Readers hold a reference count. Evicting an entry removes it from lookup at
 * once (no new readers), but the file is deleted only when the last reader
 * releases it, and until then its bytes stay in `pendingFreeBytes`. A file is
 * never truncated or rewritten in place, so a reader never sees it change.
 *
 * Byte accounting, all included in `usedBytes` (eviction acts on the first two, see managedBytes):
 *   residentBytes     complete, admitted entries
 *   fillingBytes      space reserved by admitted fills in progress
 *   pendingFreeBytes  evicted entries still being read
 *   transientBytes    fills the admission filter rejected; they stream to
 *                     their readers from a temp file, then are deleted
 * @module node/store
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import type { AdmissionDecision, EvictionPolicy } from '../policy/index.js'
import type { CommitRecord, Journal } from './journal.js'
import { objectPath, type NodePaths } from './paths.js'

export type EntryState = 'filling' | 'complete' | 'evicting' | 'failed'
export type EvictReason = 'capacity' | 'admission' | 'superseded' | 'manual'
export const EVICT_REASONS: EvictReason[] = ['capacity', 'admission', 'superseded', 'manual']

export interface Entry {
  id: string
  key: string
  ns: string
  path: string
  pathKey: string
  etag: string
  sha256: string
  size: number
  state: EntryState
  /** False when the admission filter rejected it: streamed to its readers, never kept. */
  admitted: boolean
  pinned: boolean
  superseded: boolean
  refCount: number
  hits: number
  createdAt: number
  lastAccess: number
  validatedAt: number
  /** Where the bytes are now (temp path while filling). */
  file: string
  evictReason?: EvictReason
  dirty?: boolean
}

export interface StoreOptions {
  paths: NodePaths
  budgetBytes: number
  highWatermark: number
  lowWatermark: number
  policy: EvictionPolicy
  journal: Journal
}

export class Store {
  readonly entries = new Map<string, Entry>()
  private byKey = new Map<string, Entry>()
  private current = new Map<string, Entry>()
  private filling = new Map<string, Entry>()
  residentBytes = 0
  fillingBytes = 0
  pendingFreeBytes = 0
  transientBytes = 0
  evictions: Record<EvictReason, number> = { capacity: 0, admission: 0, superseded: 0, manual: 0 }
  evictedBytes = 0
  admissionRejected = 0
  admissionRejectedBytes = 0
  readonly policy: EvictionPolicy

  constructor(readonly opts: StoreOptions) {
    this.policy = opts.policy
  }

  get usedBytes(): number {
    return this.residentBytes + this.fillingBytes + this.pendingFreeBytes + this.transientBytes
  }

  /**
   * What the eviction policy manages: complete entries plus admitted fills.
   * Pending (evicted, still read) and transient (rejected by admission) bytes
   * leave on their own when their readers finish, so evicting resident files
   * to make room for them would throw away useful data for space that is
   * about to come back. They stay in `usedBytes`, so the dashboard shows the
   * real disk footprint, which can exceed the budget by those bytes.
   */
  get managedBytes(): number {
    return this.residentBytes + this.fillingBytes
  }

  get highBytes(): number {
    return Math.floor(this.opts.budgetBytes * this.opts.highWatermark)
  }

  get lowBytes(): number {
    return Math.floor(this.opts.budgetBytes * this.opts.lowWatermark)
  }

  /** Rebuilds the index from recovery, oldest access first so LRU order survives. */
  load(records: CommitRecord[]): void {
    const sorted = [...records].sort((a, b) => a.lastAccess - b.lastAccess)
    for (const r of sorted) {
      const e: Entry = {
        ...r,
        pathKey: `${r.ns}/${r.path}`,
        state: 'complete',
        admitted: true,
        refCount: 0,
        hits: 0,
        file: objectPath(this.opts.paths, r.id),
      }
      this.entries.set(e.id, e)
      this.byKey.set(e.key, e)
      this.residentBytes += e.size
      if (!e.pinned) this.policy.insert(e.key, e.size)
      const cur = this.current.get(e.pathKey)
      if (!e.superseded && (!cur || cur.createdAt < e.createdAt)) this.current.set(e.pathKey, e)
    }
    for (const e of this.entries.values()) {
      if (this.current.get(e.pathKey) !== e && !e.superseded) e.superseded = true
      if (e.superseded && !e.pinned) this.policy.demote(e.key)
    }
  }

  findByKey(key: string): Entry | undefined {
    return this.byKey.get(key)
  }

  /** The newest committed version of a path, if still cached. */
  currentEntry(pathKey: string): Entry | undefined {
    const e = this.current.get(pathKey)
    return e && e.state === 'complete' ? e : undefined
  }

  fillingEntry(pathKey: string): Entry | undefined {
    return this.filling.get(pathKey)
  }

  createFillEntry(fields: { id: string; key: string; ns: string; path: string; etag: string; sha256: string; size: number; tempFile: string }): Entry {
    const now = Date.now()
    const e: Entry = {
      id: fields.id,
      key: fields.key,
      ns: fields.ns,
      path: fields.path,
      pathKey: `${fields.ns}/${fields.path}`,
      etag: fields.etag,
      sha256: fields.sha256,
      size: fields.size,
      state: 'filling',
      admitted: false,
      pinned: false,
      superseded: false,
      refCount: 0,
      hits: 0,
      createdAt: now,
      lastAccess: now,
      validatedAt: now,
      file: fields.tempFile,
    }
    this.entries.set(e.id, e)
    this.byKey.set(e.key, e)
    this.filling.set(e.pathKey, e)
    return e
  }

  private evictable = (key: string): boolean => {
    const e = this.byKey.get(key)
    return !!e && e.state === 'complete' && e.admitted && !e.pinned
  }

  /**
   * The admission decision for a fill whose size is now known. Admitted fills
   * reserve their bytes and evict their victims now; rejected ones stream
   * through a temp file counted as transient.
   */
  admit(entry: Entry): AdmissionDecision {
    const need = this.managedBytes + entry.size - this.opts.budgetBytes
    const decision = this.policy.admit(entry.key, entry.size, need, this.evictable)
    if (decision.admit) {
      for (const key of decision.victims) {
        const v = this.byKey.get(key)
        if (v) this.evict(v, v.superseded ? 'superseded' : 'admission')
      }
      entry.admitted = true
      this.fillingBytes += entry.size
    } else {
      entry.admitted = false
      this.transientBytes += entry.size
      this.admissionRejected++
      this.admissionRejectedBytes += entry.size
    }
    return decision
  }

  /** Publishes a verified fill: rename into objects/, journal, then visible as complete. */
  async commit(entry: Entry): Promise<void> {
    if (!entry.admitted) {
      this.filling.delete(entry.pathKey)
      // Rejected by admission: readers finish from the temp file, then it goes.
      entry.state = 'complete'
      this.byKey.delete(entry.key)
      if (entry.refCount === 0) await this.dispose(entry)
      return
    }
    const final = objectPath(this.opts.paths, entry.id)
    await fsp.mkdir(path.dirname(final), { recursive: true })
    await fsp.rename(entry.file, final)
    await syncDir(path.dirname(final))
    entry.file = final
    const now = Date.now()
    entry.validatedAt = now
    await this.opts.journal.append(this.commitRecord(entry), true)
    this.fillingBytes -= entry.size
    this.residentBytes += entry.size
    entry.state = 'complete'
    this.policy.insert(entry.key, entry.size)
    const previous = this.current.get(entry.pathKey)
    this.current.set(entry.pathKey, entry)
    // The fill stays the path's lookup target until the commit is durable, so no request starts a second fetch.
    if (this.filling.get(entry.pathKey) === entry) this.filling.delete(entry.pathKey)
    if (previous && previous !== entry) this.supersede(previous)
    this.maybeEvict()
  }

  failFill(entry: Entry): void {
    if (this.filling.get(entry.pathKey) === entry) this.filling.delete(entry.pathKey)
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key)
    if (entry.admitted) this.fillingBytes -= entry.size
    else this.transientBytes -= entry.size
    entry.admitted = false
    entry.state = 'failed'
    // The temp file goes when its last reader lets go (they are being aborted).
    if (entry.refCount === 0) void this.dispose(entry, false)
    else this.transientBytes += entry.size
  }

  /** A newer version was committed: this one is first in line for eviction. */
  supersede(entry: Entry): void {
    if (entry.superseded) return
    entry.superseded = true
    if (this.current.get(entry.pathKey) === entry) this.current.delete(entry.pathKey)
    if (entry.state === 'complete' && !entry.pinned) this.policy.demote(entry.key)
    void this.opts.journal.append({ op: 'supersede', id: entry.id }).catch(() => undefined)
  }

  /** A path the origin says is gone (404). */
  forgetPath(pathKey: string): void {
    const e = this.current.get(pathKey)
    if (e) this.supersede(e)
  }

  acquire(entry: Entry): boolean {
    if (entry.state === 'evicting' || entry.state === 'failed') return false
    entry.refCount++
    entry.lastAccess = Date.now()
    entry.dirty = true
    return true
  }

  release(entry: Entry): void {
    entry.refCount = Math.max(0, entry.refCount - 1)
    if (entry.refCount > 0) return
    if (entry.state === 'evicting') void this.free(entry)
    else if (entry.state === 'failed') void this.dispose(entry, true)
    else if (entry.state === 'complete' && !entry.admitted) void this.dispose(entry)
  }

  onHit(entry: Entry): void {
    entry.hits++
    if (entry.state === 'complete' && entry.admitted && !entry.pinned) this.policy.onHit(entry.key)
  }

  touchValidated(entry: Entry): void {
    entry.validatedAt = Date.now()
    entry.dirty = true
  }

  /**
   * Evicting removes the entry from lookup immediately. If nobody is reading
   * it the file is deleted now; otherwise its bytes stay accounted as pending
   * until the last reader releases it.
   */
  evict(entry: Entry, reason: EvictReason): boolean {
    if (entry.state !== 'complete' || !entry.admitted) return false
    if (entry.pinned && reason !== 'manual') return false
    this.policy.remove(entry.key)
    if (this.byKey.get(entry.key) === entry) this.byKey.delete(entry.key)
    if (this.current.get(entry.pathKey) === entry) this.current.delete(entry.pathKey)
    entry.state = 'evicting'
    entry.evictReason = reason
    entry.pinned = false
    this.residentBytes -= entry.size
    this.evictions[reason]++
    this.evictedBytes += entry.size
    void this.opts.journal.append({ op: 'evict', id: entry.id, reason, ts: Date.now() }).catch(() => undefined)
    if (entry.refCount === 0) void this.free(entry, false)
    else this.pendingFreeBytes += entry.size
    return true
  }

  private async free(entry: Entry, wasPending = true): Promise<void> {
    if (!this.entries.has(entry.id)) return
    this.entries.delete(entry.id)
    if (wasPending) this.pendingFreeBytes -= entry.size
    await fsp.rm(entry.file, { force: true }).catch(() => undefined)
    await this.opts.journal.append({ op: 'free', id: entry.id, ts: Date.now() }).catch(() => undefined)
  }

  /** Deletes a transient (rejected or failed) fill's temp file. */
  private async dispose(entry: Entry, counted = true): Promise<void> {
    if (!this.entries.has(entry.id)) return
    this.entries.delete(entry.id)
    if (counted) this.transientBytes -= entry.size
    await fsp.rm(entry.file, { force: true }).catch(() => undefined)
  }

  setPinned(entry: Entry, pinned: boolean): boolean {
    if (entry.state !== 'complete' || !entry.admitted || entry.pinned === pinned) return false
    entry.pinned = pinned
    if (pinned) this.policy.remove(entry.key)
    else {
      this.policy.insert(entry.key, entry.size)
      if (entry.superseded) this.policy.demote(entry.key)
    }
    void this.opts.journal.append({ op: 'pin', id: entry.id, pinned }).catch(() => undefined)
    return true
  }

  /** Above the high watermark, evict down to the low watermark. */
  maybeEvict(): number {
    if (this.managedBytes <= this.highBytes) return 0
    const need = this.managedBytes - this.lowBytes
    if (need <= 0) return 0
    let n = 0
    for (const key of this.policy.victims(need, this.evictable)) {
      const v = this.byKey.get(key)
      if (v && this.evict(v, v.superseded ? 'superseded' : 'capacity')) n++
    }
    return n
  }

  /** Access-time checkpoint (batched, not per read). */
  async checkpoint(): Promise<number> {
    let n = 0
    for (const e of this.entries.values()) {
      if (!e.dirty || e.state !== 'complete' || !e.admitted) continue
      e.dirty = false
      await this.opts.journal.append({ op: 'touch', id: e.id, lastAccess: e.lastAccess, validatedAt: e.validatedAt })
      n++
    }
    return n
  }

  liveRecords(): CommitRecord[] {
    return [...this.entries.values()].filter((e) => e.state === 'complete' && e.admitted).map((e) => this.commitRecord(e))
  }

  private commitRecord(e: Entry): CommitRecord {
    return {
      op: 'commit',
      id: e.id,
      key: e.key,
      ns: e.ns,
      path: e.path,
      etag: e.etag,
      sha256: e.sha256,
      size: e.size,
      createdAt: e.createdAt,
      validatedAt: e.validatedAt,
      lastAccess: e.lastAccess,
      pinned: e.pinned,
      superseded: e.superseded,
    }
  }
}

async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await fsp.open(dir, 'r')
    await fh.sync().catch(() => undefined)
    await fh.close()
  } catch {
    /* directory fsync is best effort on platforms that refuse it */
  }
}
