/**
 * One JSON line per finished request, appended to <dataDir>/access.log, plus
 * an in-memory ring of recent lines. The dashboard's counters are kept
 * separately (stats.ts); the log is what an independent check recomputes
 * hit ratios from. `epoch` changes on a stats reset so both can be compared
 * over the same window.
 * @module node/access-log
 */
import { createWriteStream, readFileSync, existsSync, type WriteStream } from 'node:fs'

export type CacheStatus = 'HIT' | 'MISS' | 'COALESCED' | 'REVALIDATED' | 'STALE' | 'DENIED' | 'ERROR'
export const HIT_STATUSES: CacheStatus[] = ['HIT', 'COALESCED', 'REVALIDATED', 'STALE']

export interface AccessRecord {
  ts: number
  epoch: number
  node: string
  user: string
  tenant: string
  ns: string
  path: string
  key: string | null
  status: number
  cache: CacheStatus
  admission: 'admitted' | 'bypass' | null
  bytes: number
  size: number | null
  range: string | null
  durationMs: number
  aborted: boolean
  staleSeconds: number | null
  policy: string | null
  detail: string | null
}

export class AccessLog {
  private stream: WriteStream | null = null
  private recent: AccessRecord[] = []
  epoch = 1

  constructor(readonly file: string | null) {}

  open(): void {
    if (this.file) this.stream = createWriteStream(this.file, { flags: 'a' })
  }

  write(rec: AccessRecord): void {
    this.recent.push(rec)
    if (this.recent.length > 500) this.recent.splice(0, this.recent.length - 500)
    this.stream?.write(`${JSON.stringify(rec)}\n`)
  }

  latest(limit: number): AccessRecord[] {
    return this.recent.slice(-limit).reverse()
  }

  /** Every record of an epoch, read back from the file. */
  readEpoch(epoch: number): AccessRecord[] {
    if (!this.file || !existsSync(this.file)) return this.recent.filter((r) => r.epoch === epoch)
    const out: AccessRecord[] = []
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line) continue
      try {
        const r = JSON.parse(line) as AccessRecord
        if (r.epoch === epoch) out.push(r)
      } catch {
        /* torn line */
      }
    }
    return out
  }

  close(): Promise<void> {
    return new Promise((resolve) => (this.stream ? this.stream.end(() => resolve()) : resolve()))
  }
}
