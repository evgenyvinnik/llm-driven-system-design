/**
 * A host's disk: chunk files, the per-version bitmap, and state.json (which
 * versions it holds, their states, and the current/previous pointers).
 *
 * Commit order for a chunk: verify the hash in memory → write a temp file →
 * rename it into place → set the bit → persist the bitmap (temp + rename). A
 * crash before the bitmap write leaves an unverified file that is fetched
 * again; a set bit always means a verified chunk is on disk. That bitmap is
 * what resume reads.
 * @module host/store
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { VersionState } from '../domain/activation.js'
import { Bitmap } from '../domain/bitmap.js'
import { sha256Hex, type SignedManifest } from '../domain/manifest.js'

export interface VersionRecord {
  version: string
  state: VersionState
  distributionId: string | null
  chunkCount: number
  chunkSize: number
  fileSize: number
  manifest: SignedManifest | null
  touchedAt: number
  verifiedAt?: number
  stagedAt?: number
  rejectedReason?: string
}

export interface DistCounters {
  distributionId: string
  version: string
  startedAt: number
  completedAt: number | null
  bytesFromOrigin: number
  bytesSameRack: number
  bytesCrossRack: number
  bytesUploaded: number
  chunksFetched: number
  corruptRejected: number
  /** Chunks the bitmap already had when this process started (resume). */
  resumedChunks: number
}

export interface HostState {
  hostId: string
  current: string | null
  previous: string | null
  versions: Record<string, VersionRecord>
  counters: Record<string, DistCounters>
  rejectedDistributions: Record<string, string>
}

function atomicWriteSync(path: string, data: string): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, path)
}

export class HostStore {
  state: HostState

  constructor(
    readonly root: string,
    hostId: string,
  ) {
    mkdirSync(join(root, 'versions'), { recursive: true })
    const path = join(root, 'state.json')
    this.state = existsSync(path)
      ? (JSON.parse(readFileSync(path, 'utf8')) as HostState)
      : { hostId, current: null, previous: null, versions: {}, counters: {}, rejectedDistributions: {} }
    this.state.rejectedDistributions ??= {}
  }

  saveState(): void {
    atomicWriteSync(join(this.root, 'state.json'), JSON.stringify(this.state))
  }

  versionDir(version: string): string {
    return join(this.root, 'versions', version)
  }

  chunkPath(version: string, index: number): string {
    return join(this.versionDir(version), 'chunks', `${String(index).padStart(5, '0')}.bin`)
  }

  bitmapPath(version: string): string {
    return join(this.versionDir(version), 'bitmap')
  }

  /** Prepares a version directory and removes temp files a crash left behind. */
  prepare(version: string): void {
    const dir = join(this.versionDir(version), 'chunks')
    mkdirSync(dir, { recursive: true })
    for (const f of readdirSync(dir)) if (f.endsWith('.tmp')) rmSync(join(dir, f), { force: true })
  }

  loadBitmap(version: string, size: number): Bitmap {
    const path = this.bitmapPath(version)
    if (!existsSync(path)) return new Bitmap(size)
    return Bitmap.fromBase64(readFileSync(path, 'utf8').trim(), size)
  }

  persistBitmap(version: string, bitmap: Bitmap): void {
    atomicWriteSync(this.bitmapPath(version), bitmap.toBase64())
  }

  async writeChunk(version: string, index: number, data: Buffer): Promise<void> {
    const path = this.chunkPath(version, index)
    await writeFile(`${path}.tmp`, data)
    await rename(`${path}.tmp`, path)
  }

  readChunk(version: string, index: number): Promise<Buffer> {
    return readFile(this.chunkPath(version, index))
  }

  /** Flips one byte in a stored chunk: the "bad disk" chaos fault. */
  corruptChunkOnDisk(version: string, index: number): void {
    const path = this.chunkPath(version, index)
    const data = readFileSync(path)
    data[Math.floor(data.length / 2)] ^= 0xff
    writeFileSync(path, data)
  }

  /** Re-hashes every chunk from disk; returns the indices that don't match. */
  async rehash(version: string, manifest: SignedManifest['manifest']): Promise<number[]> {
    const bad: number[] = []
    for (const c of manifest.chunks) {
      const data = await readFile(this.chunkPath(version, c.index)).catch(() => null)
      if (!data || data.length !== c.size || sha256Hex(data) !== c.sha256) bad.push(c.index)
    }
    return bad
  }

  evict(version: string): void {
    rmSync(this.versionDir(version), { recursive: true, force: true })
    const rec = this.state.versions[version]
    if (rec) rec.state = 'evicted'
  }

  purge(version: string): void {
    rmSync(this.versionDir(version), { recursive: true, force: true })
    delete this.state.versions[version]
    for (const [id, c] of Object.entries(this.state.counters)) if (c.version === version) delete this.state.counters[id]
  }
}
