/**
 * Crash recovery: rebuild the index from the journal, then make the disk
 * agree with it.
 *
 * 1. Every file in tmp/ is a fill that never committed: delete it. Nothing
 *    half-written survives a restart.
 * 2. Replay the journal: commits, evictions, frees, pins, supersedes, touches.
 * 3. An entry evicted but not freed (a reader held it when we crashed) has no
 *    readers now: delete its file.
 * 4. A committed entry whose file is missing or the wrong size is dropped.
 * 5. A file in objects/ that no live entry names was renamed but never
 *    journaled (crash between rename and append): delete it.
 * @module node/recovery
 */
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { Journal, type CommitRecord } from './journal.js'
import { objectPath, type NodePaths } from './paths.js'

export interface RecoveryReport {
  entries: CommitRecord[]
  journalRecords: number
  tornRecords: number
  tempFilesRemoved: number
  orphanFilesRemoved: number
  missingDropped: number
  evictedFreed: number
  durationMs: number
  at: number
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  let items: import('node:fs').Dirent[]
  try {
    items = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const it of items) {
    const full = path.join(dir, it.name)
    if (it.isDirectory()) out.push(...(await listFiles(full)))
    else out.push(full)
  }
  return out
}

export async function recover(paths: NodePaths): Promise<RecoveryReport> {
  const started = Date.now()
  await fsp.mkdir(paths.objects, { recursive: true })
  await fsp.mkdir(paths.tmp, { recursive: true })

  let tempFilesRemoved = 0
  for (const f of await listFiles(paths.tmp)) {
    await fsp.rm(f, { force: true })
    tempFilesRemoved++
  }

  const { records, torn } = Journal.replay(paths.journal)
  const live = new Map<string, CommitRecord>()
  const evicted = new Set<string>()
  for (const r of records) {
    if (r.op === 'commit') live.set(r.id, { ...r })
    else if (r.op === 'evict') {
      if (live.delete(r.id)) evicted.add(r.id)
    } else if (r.op === 'free') evicted.delete(r.id)
    else {
      const e = live.get(r.id)
      if (!e) continue
      if (r.op === 'pin') e.pinned = r.pinned
      else if (r.op === 'supersede') e.superseded = true
      else if (r.op === 'touch') {
        e.lastAccess = Math.max(e.lastAccess, r.lastAccess)
        e.validatedAt = Math.max(e.validatedAt, r.validatedAt)
      }
    }
  }

  let evictedFreed = 0
  for (const id of evicted) {
    await fsp.rm(objectPath(paths, id), { force: true })
    evictedFreed++
  }

  let missingDropped = 0
  for (const [id, e] of live) {
    const st = await fsp.stat(objectPath(paths, id)).catch(() => null)
    if (!st || st.size !== e.size) {
      live.delete(id)
      missingDropped++
    }
  }

  // Two live entries for one key can't happen in normal operation; keep the newest.
  const byKey = new Map<string, CommitRecord>()
  for (const e of live.values()) {
    const prev = byKey.get(e.key)
    if (!prev || prev.createdAt < e.createdAt) byKey.set(e.key, e)
  }

  let orphanFilesRemoved = 0
  const keep = new Set([...byKey.values()].map((e) => e.id))
  for (const f of await listFiles(paths.objects)) {
    if (!keep.has(path.basename(f))) {
      await fsp.rm(f, { force: true })
      orphanFilesRemoved++
    }
  }

  return {
    entries: [...byKey.values()],
    journalRecords: records.length,
    tornRecords: torn,
    tempFilesRemoved,
    orphanFilesRemoved,
    missingDropped,
    evictedFreed,
    durationMs: Date.now() - started,
    at: Date.now(),
  }
}
