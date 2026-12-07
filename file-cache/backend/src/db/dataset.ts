/**
 * The origin dataset: deterministic pseudo-random files (AES-CTR keystream
 * keyed by the object key), so a re-seed produces the same bytes and hashes.
 * About 450 MB in total: many small files per tenant, a few large "model"
 * files, and the scan set (big files read once by the load generator's scan).
 * @module db/dataset
 */
import { createCipheriv, createHash } from 'node:crypto'
import { logUniform, mulberry32 } from '../sim/prng.js'

export interface DatasetFile {
  key: string
  size: number
  kind: 'small' | 'large' | 'scan'
}

const MB = 1024 * 1024

export function datasetPlan(): DatasetFile[] {
  const rand = mulberry32(7)
  const files: DatasetFile[] = []
  const smalls: [string, number][] = [
    ['tenant-a/configs', 240],
    ['tenant-b/configs', 120],
    ['shared/assets', 80],
  ]
  for (const [prefix, n] of smalls) {
    for (let i = 0; i < n; i++) files.push({ key: `${prefix}/file-${String(i).padStart(4, '0')}.bin`, size: logUniform(8 * 1024, 96 * 1024, rand), kind: 'small' })
  }
  const large: [string, number][] = [
    ['tenant-a/models/encoder-v3.bin', 24 * MB],
    ['tenant-a/models/tokenizer-v3.bin', 8 * MB],
    ['tenant-a/models/ranker-v2.bin', 32 * MB],
    ['tenant-b/models/classifier.bin', 24 * MB],
    ['tenant-b/models/embeddings.bin', 40 * MB],
    ['shared/models/base-weights.bin', 64 * MB],
    ['shared/models/vocab.bin', 16 * MB],
  ]
  for (const [key, size] of large) files.push({ key, size, kind: 'large' })
  for (let i = 0; i < 4; i++) files.push({ key: `tenant-a/datasets/scan-${i}.bin`, size: 48 * MB, kind: 'scan' })
  files.push({ key: 'shared/catalog.json', size: 4096, kind: 'small' })
  return files
}

export function fileBytes(key: string, size: number): Buffer {
  const k = createHash('sha256').update(`file-cache:${key}`).digest()
  const cipher = createCipheriv('aes-128-ctr', k.subarray(0, 16), k.subarray(16, 32))
  return cipher.update(Buffer.alloc(size))
}
