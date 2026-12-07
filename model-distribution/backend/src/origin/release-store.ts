/**
 * The release service's store: builds a release payload, chunks and hashes it,
 * and signs the manifest with the release key. The payload is a deterministic
 * AES-CTR keystream seeded by the version, standing in for model weights:
 * incompressible, reproducible, and generated at hundreds of MB/s.
 * @module origin/release-store
 */
import { createCipheriv, createHash, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { rootHashOf, sha256Hex, signManifest, type ChunkEntry, type Manifest, type ManifestMetadata, type SignedManifest } from '../domain/manifest.js'

export interface BuildRequest {
  version: string
  fileSize: number
  chunkSize: number
  metadata: ManifestMetadata
}

export class ReleaseStore {
  constructor(
    private readonly root: string,
    private readonly key: KeyObject,
    private readonly keyId: string,
  ) {
    mkdirSync(root, { recursive: true })
  }

  dir(version: string): string {
    return join(this.root, version)
  }

  chunkPath(version: string, index: number): string {
    return join(this.dir(version), `${String(index).padStart(5, '0')}.bin`)
  }

  get(version: string): SignedManifest | null {
    const path = join(this.dir(version), 'manifest.json')
    return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as SignedManifest) : null
  }

  /** Idempotent by version: the same request returns the stored envelope; a different one is refused. */
  build(req: BuildRequest): { envelope: SignedManifest; created: boolean } {
    const existing = this.get(req.version)
    if (existing) {
      const m = existing.manifest
      if (m.fileSize !== req.fileSize || m.chunkSize !== req.chunkSize || (m.metadata.healthFault?.errorRate ?? 0) !== (req.metadata.healthFault?.errorRate ?? 0)) {
        throw Object.assign(new Error(`version ${req.version} already exists with different content`), { code: 'VERSION_EXISTS' })
      }
      return { envelope: existing, created: false }
    }
    const dir = this.dir(req.version)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    const key = createHash('sha256').update(`model-distribution:${req.version}`).digest().subarray(0, 16)
    const cipher = createCipheriv('aes-128-ctr', key, Buffer.alloc(16))
    const chunks: ChunkEntry[] = []
    const count = Math.ceil(req.fileSize / req.chunkSize)
    for (let i = 0; i < count; i++) {
      const size = Math.min(req.chunkSize, req.fileSize - i * req.chunkSize)
      const data = cipher.update(Buffer.alloc(size))
      writeFileSync(this.chunkPath(req.version, i), data)
      chunks.push({ index: i, size, sha256: sha256Hex(data) })
    }
    const manifest: Manifest = {
      schema: 1,
      version: req.version,
      artifact: req.metadata.kind === 'experiment' ? 'experiment-payload' : 'model-weights',
      createdAt: new Date().toISOString(),
      fileSize: req.fileSize,
      chunkSize: req.chunkSize,
      chunkCount: count,
      hashAlgorithm: 'sha256',
      rootHash: rootHashOf(chunks),
      chunks,
      metadata: req.metadata,
    }
    const envelope = signManifest(manifest, this.key, this.keyId)
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(envelope))
    return { envelope, created: true }
  }

  readChunk(version: string, index: number): Promise<Buffer> {
    return readFile(this.chunkPath(version, index))
  }

  /** Keeps the newest `keep` payloads (plus any pinned ones); deletes the rest. */
  retain(keep: number, pinned: string[]): string[] {
    const versions = readdirSync(this.root)
      .filter((v) => existsSync(join(this.dir(v), 'manifest.json')))
      .map((v) => ({ v, at: statSync(join(this.dir(v), 'manifest.json')).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    const removed: string[] = []
    versions.slice(keep).forEach(({ v }) => {
      if (pinned.includes(v)) return
      rmSync(this.dir(v), { recursive: true, force: true })
      removed.push(v)
    })
    return removed
  }
}
