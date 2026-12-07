/**
 * The node's index journal: one JSON line per state change, appended in
 * order. A commit record is written (and fsynced) only after the file has
 * been verified, fsynced and renamed into objects/, so a committed record
 * always points at complete bytes. Access times are checkpointed in batches
 * rather than per read. Recovery replays the journal, then reconciles it with
 * a scan of the disk (see recovery.ts) and rewrites it as a compact snapshot.
 * @module node/journal
 */
import { promises as fsp, readFileSync, existsSync } from 'node:fs'

export interface CommitRecord {
  op: 'commit'
  id: string
  key: string
  ns: string
  path: string
  etag: string
  sha256: string
  size: number
  createdAt: number
  validatedAt: number
  lastAccess: number
  pinned: boolean
  superseded: boolean
}

export type JournalRecord =
  | CommitRecord
  | { op: 'evict'; id: string; reason: string; ts: number }
  | { op: 'free'; id: string; ts: number }
  | { op: 'pin'; id: string; pinned: boolean }
  | { op: 'supersede'; id: string }
  | { op: 'touch'; id: string; lastAccess: number; validatedAt: number }

export class Journal {
  private handle: fsp.FileHandle | null = null
  private chain: Promise<void> = Promise.resolve()
  lines = 0

  constructor(readonly file: string) {}

  async open(): Promise<void> {
    this.handle = await fsp.open(this.file, 'a')
  }

  /** Appends in order. `sync` waits for the record to reach the disk. */
  append(record: JournalRecord, sync = false): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    const next = this.chain.then(async () => {
      if (!this.handle) throw new Error('journal not open')
      await this.handle.write(line)
      if (sync) await this.handle.datasync()
      this.lines++
    })
    this.chain = next.catch(() => undefined)
    return next
  }

  /** Reads every intact record; a torn last line (crash mid-append) is ignored. */
  static replay(file: string): { records: JournalRecord[]; torn: number } {
    if (!existsSync(file)) return { records: [], torn: 0 }
    const records: JournalRecord[] = []
    let torn = 0
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line) as JournalRecord)
      } catch {
        torn++
      }
    }
    return { records, torn }
  }

  /** Atomically replaces the journal with a snapshot of live entries. */
  async compact(records: JournalRecord[]): Promise<void> {
    await this.chain
    await this.handle?.close()
    this.handle = null
    const tmp = `${this.file}.compact`
    const fh = await fsp.open(tmp, 'w')
    await fh.write(records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''))
    await fh.datasync()
    await fh.close()
    await fsp.rename(tmp, this.file)
    this.lines = records.length
    await this.open()
  }

  async close(): Promise<void> {
    await this.chain
    await this.handle?.close()
    this.handle = null
  }
}
