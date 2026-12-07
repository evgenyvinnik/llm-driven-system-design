/**
 * Block manifests. The origin publishes, next to every object, the SHA-256 of
 * each 1 MiB block plus the whole-file hash, addressed by that whole-file hash.
 * A cache node verifies each block as it lands, so readers following a fill in
 * progress are only ever handed verified bytes, and a corrupted or spliced
 * download fails at the first bad block instead of at the end.
 * @module shared/manifest
 */
import { createHash } from 'node:crypto'

export const BLOCK_SIZE = 1024 * 1024

export interface Manifest {
  sha256: string
  size: number
  blockSize: number
  blocks: string[]
}

export function buildManifest(bytes: Buffer, blockSize = BLOCK_SIZE): Manifest {
  const blocks: string[] = []
  for (let off = 0; off < bytes.length; off += blockSize) {
    blocks.push(createHash('sha256').update(bytes.subarray(off, Math.min(off + blockSize, bytes.length))).digest('hex'))
  }
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, blockSize, blocks }
}

export function manifestKey(sha256: string): string {
  return `__manifests/${sha256}.json`
}

export function isManifest(value: unknown): value is Manifest {
  const m = value as Manifest
  return !!m && typeof m.sha256 === 'string' && typeof m.size === 'number' && typeof m.blockSize === 'number' && Array.isArray(m.blocks)
}
