/**
 * In-memory stand-in for blobstore.ts with the same exports, used by tests so
 * the real origin proxy (chaos switches, throttling, conditional requests)
 * runs without MinIO.
 * @module origin/memory-blobstore
 */
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { buildManifest, type Manifest } from '../shared/manifest.js'
import type { ObjectInfo } from './blobstore.js'

interface Stored {
  bytes: Buffer
  etag: string
  version: number
  sha256: string
  lastModified: string
}

const objects = new Map<string, Stored>()
const manifests = new Map<string, Manifest>()

export const minio = null

export function __reset(): void {
  objects.clear()
  manifests.clear()
}

export function __get(key: string): Buffer | undefined {
  return objects.get(key)?.bytes
}

export function withTimeout<T>(p: Promise<T>): Promise<T> {
  return p
}

export async function ensureBucket(): Promise<void> {}

export function isNotFound(err: unknown): boolean {
  return (err as { code?: string }).code === 'NotFound'
}

export async function putWithManifest(key: string, bytes: Buffer, version: number): Promise<{ etag: string; manifest: Manifest }> {
  const manifest = buildManifest(bytes)
  manifests.set(manifest.sha256, manifest)
  const etag = createHash('md5').update(bytes).digest('hex')
  objects.set(key, { bytes: Buffer.from(bytes), etag, version, sha256: manifest.sha256, lastModified: new Date().toISOString() })
  return { etag, manifest }
}

export async function statObject(key: string): Promise<ObjectInfo | null> {
  const o = objects.get(key)
  return o ? { key, size: o.bytes.length, etag: o.etag, sha256: o.sha256, version: o.version, lastModified: o.lastModified } : null
}

export async function getRange(key: string, offset: number, length: number): Promise<Readable> {
  const o = objects.get(key)
  if (!o) throw Object.assign(new Error('not found'), { code: 'NotFound' })
  const slice = o.bytes.subarray(offset, offset + length)
  const parts: Buffer[] = []
  for (let i = 0; i < slice.length; i += 64 * 1024) parts.push(slice.subarray(i, i + 64 * 1024))
  return Readable.from(parts)
}

export async function getBuffer(key: string): Promise<Buffer> {
  const o = objects.get(key)
  if (!o) throw Object.assign(new Error('not found'), { code: 'NotFound' })
  return Buffer.from(o.bytes)
}

export async function getManifest(sha256: string): Promise<Manifest | null> {
  return manifests.get(sha256) ?? null
}

export async function listObjects(prefix: string): Promise<ObjectInfo[]> {
  return [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.bytes.length, etag: o.etag, sha256: o.sha256, version: o.version, lastModified: o.lastModified }))
}

export async function mutateObject(key: string): Promise<{ etag: string; version: number; sha256: string }> {
  const o = objects.get(key)
  if (!o) throw Object.assign(new Error('not found'), { code: 'NotFound' })
  const bytes = Buffer.from(o.bytes)
  const stamp = Buffer.from(`version ${o.version + 1} ${Date.now()} `)
  stamp.copy(bytes, 0)
  stamp.copy(bytes, Math.max(0, Math.floor(bytes.length / 2)))
  const { etag, manifest } = await putWithManifest(key, bytes, o.version + 1)
  return { etag, version: o.version + 1, sha256: manifest.sha256 }
}
