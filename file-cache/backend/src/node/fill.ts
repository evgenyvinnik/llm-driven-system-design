/**
 * One origin download, shared by every reader of that file version.
 *
 * The fill writes to a temp file and never to the final path. Each 1 MiB
 * block is hashed as it lands and checked against the origin's block
 * manifest; `verifiedBytes` only advances past verified blocks, and readers
 * following the fill never read beyond it. The whole-file SHA-256 and the
 * size are checked at the end, the file is fsynced, and only then does the
 * store rename it into place and journal it. The last byte of the file is
 * withheld from streaming readers until that commit, so no client can receive
 * a complete response for a fill that later fails.
 *
 * The fill is owned by the node, not by any request: a reader that goes away
 * only releases its own reference. If the fill fails, every reader is cut off
 * mid-response (never ended cleanly) and the next request starts a new fill.
 * @module node/fill
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { promises as fsp } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { BLOCK_SIZE, type Manifest } from '../shared/manifest.js'
import type { Entry } from './store.js'

export class VerifyError extends Error {
  constructor(
    message: string,
    public reason: 'short-body' | 'long-body' | 'size-mismatch' | 'block-hash' | 'sha256' | 'manifest',
  ) {
    super(message)
  }
}

export type FillState = 'running' | 'committed' | 'failed'

export interface FillSummary {
  id: string
  key: string
  ns: string
  path: string
  size: number
  bytesWritten: number
  verifiedBytes: number
  state: FillState
  admitted: boolean
  readers: number
  coalesced: number
  startedAt: number
  finishedAt: number | null
  error: string | null
  failReason: string | null
  verifiedBy: 'blocks' | 'whole-file' | 'size-only'
}

export interface FillHooks {
  onBytes(n: number): void
  commit(fill: Fill): Promise<void>
  failed(fill: Fill, err: Error): void
  done(): void
}

export class Fill extends EventEmitter {
  state: FillState = 'running'
  bytesWritten = 0
  verifiedBytes = 0
  readers = 0
  coalesced = 0
  error: Error | null = null
  failReason: string | null = null
  manifest: Manifest | null = null
  readonly startedAt = Date.now()
  finishedAt: number | null = null

  constructor(
    readonly entry: Entry,
    readonly tempFile: string,
    readonly expectedSha256: string | null,
  ) {
    super()
    this.setMaxListeners(0)
  }

  /** Bytes a streaming reader may send now. */
  get readableBytes(): number {
    if (this.state === 'committed') return this.entry.size
    return Math.min(this.verifiedBytes, Math.max(0, this.entry.size - 1))
  }

  get verifiedBy(): FillSummary['verifiedBy'] {
    if (this.manifest) return 'blocks'
    return this.expectedSha256 ? 'whole-file' : 'size-only'
  }

  async run(body: IncomingMessage, manifestPromise: Promise<Manifest | null>, hooks: FillHooks): Promise<void> {
    const size = this.entry.size
    let fh: fsp.FileHandle | null = null
    try {
      fh = await fsp.open(this.tempFile, 'wx')
      if (this.expectedSha256 && size > BLOCK_SIZE) {
        const m = await manifestPromise
        if (m) {
          if (m.sha256 !== this.expectedSha256) throw new VerifyError('manifest does not match the content hash', 'manifest')
          if (m.size !== size) throw new VerifyError(`origin declared ${size} bytes but the object has ${m.size}`, 'size-mismatch')
          this.manifest = m
        }
      }
      const blockSize = this.manifest?.blockSize ?? BLOCK_SIZE
      const whole = createHash('sha256')
      let block = createHash('sha256')
      let blockFill = 0
      let blockIndex = 0
      for await (const raw of body) {
        const chunk = raw as Buffer
        if (this.bytesWritten + chunk.length > size) throw new VerifyError('origin sent more bytes than it declared', 'long-body')
        await fh.write(chunk, 0, chunk.length, this.bytesWritten)
        whole.update(chunk)
        let off = 0
        while (off < chunk.length) {
          const take = Math.min(blockSize - blockFill, chunk.length - off)
          block.update(chunk.subarray(off, off + take))
          blockFill += take
          off += take
          const pos = this.bytesWritten + off
          if (blockFill === blockSize || pos === size) {
            const digest = block.digest('hex')
            if (this.manifest && digest !== this.manifest.blocks[blockIndex]) throw new VerifyError(`block ${blockIndex} hash mismatch`, 'block-hash')
            blockIndex++
            block = createHash('sha256')
            blockFill = 0
            if (this.manifest) this.verifiedBytes = Math.min(size, blockIndex * blockSize)
          }
        }
        this.bytesWritten += chunk.length
        hooks.onBytes(chunk.length)
        this.emit('progress')
      }
      if (this.bytesWritten !== size) throw new VerifyError(`short body: ${this.bytesWritten} of ${size} bytes`, 'short-body')
      const digest = whole.digest('hex')
      if (this.expectedSha256 && digest !== this.expectedSha256) throw new VerifyError('whole-file sha256 mismatch', 'sha256')
      await fh.datasync()
      await fh.close()
      fh = null
      this.entry.sha256 = digest
      await hooks.commit(this)
      this.verifiedBytes = size
      this.state = 'committed'
      this.finishedAt = Date.now()
      this.emit('committed')
    } catch (err) {
      body.destroy()
      await fh?.close().catch(() => undefined)
      const e = err instanceof Error ? err : new Error(String(err))
      this.error = e
      this.failReason = e instanceof VerifyError ? e.reason : 'origin-stream'
      this.state = 'failed'
      this.finishedAt = Date.now()
      hooks.failed(this, e)
      this.emit('failed', e)
    } finally {
      hooks.done()
    }
  }

  /** Resolves on the next progress, commit or failure. */
  changed(): Promise<void> {
    if (this.state !== 'running') return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        this.off('progress', done)
        this.off('committed', done)
        this.off('failed', done)
        resolve()
      }
      this.on('progress', done)
      this.on('committed', done)
      this.on('failed', done)
    })
  }

  summary(): FillSummary {
    return {
      id: this.entry.id,
      key: this.entry.key,
      ns: this.entry.ns,
      path: this.entry.path,
      size: this.entry.size,
      bytesWritten: this.bytesWritten,
      verifiedBytes: this.verifiedBytes,
      state: this.state,
      admitted: this.entry.admitted,
      readers: this.readers,
      coalesced: this.coalesced,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      error: this.error?.message ?? null,
      failReason: this.failReason,
      verifiedBy: this.verifiedBy,
    }
  }
}
