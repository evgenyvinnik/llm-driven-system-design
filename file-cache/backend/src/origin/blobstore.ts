/**
 * The origin's backing store: MinIO, one bucket. Each object carries its
 * SHA-256 and a version number as user metadata, and its block manifest is a
 * sidecar object addressed by that SHA-256. Every call has a timeout, so a
 * hung MinIO fails a request instead of holding it forever.
 * @module origin/blobstore
 */
import * as Minio from 'minio'
import type { Readable } from 'node:stream'
import { config } from '../shared/config.js'
import { buildManifest, manifestKey, type Manifest } from '../shared/manifest.js'

export const minio = new Minio.Client({
  endPoint: config.minio.endPoint,
  port: config.minio.port,
  useSSL: config.minio.useSSL,
  accessKey: config.minio.accessKey,
  secretKey: config.minio.secretKey,
})
const bucket = config.minio.bucket

export function withTimeout<T>(p: Promise<T>, what: string, ms = config.minio.timeoutMs): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`minio ${what} timed out after ${ms} ms`), { code: 'ETIMEDOUT' })), ms)
  })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

export async function ensureBucket(): Promise<void> {
  const exists = await withTimeout(minio.bucketExists(bucket), 'bucketExists')
  if (!exists) {
    await withTimeout(minio.makeBucket(bucket), 'makeBucket').catch((err: Error & { code?: string }) => {
      if (err.code !== 'BucketAlreadyOwnedByYou' && err.code !== 'BucketAlreadyExists') throw err
    })
  }
}

export interface ObjectInfo {
  key: string
  size: number
  etag: string
  sha256: string | null
  version: number
  lastModified: string
}

function meta(m: Record<string, unknown>, name: string): string | undefined {
  const v = m[name] ?? m[`x-amz-meta-${name}`] ?? m[name.toLowerCase()]
  return typeof v === 'string' ? v : undefined
}

export function isNotFound(err: unknown): boolean {
  const code = (err as { code?: string }).code
  return code === 'NotFound' || code === 'NoSuchKey'
}

export async function statObject(key: string): Promise<ObjectInfo | null> {
  try {
    const s = await withTimeout(minio.statObject(bucket, key), 'stat')
    const m = (s.metaData ?? {}) as Record<string, unknown>
    return {
      key,
      size: s.size,
      etag: s.etag,
      sha256: meta(m, 'sha256') ?? null,
      version: Number(meta(m, 'version') ?? 1),
      lastModified: new Date(s.lastModified).toISOString(),
    }
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

export function getRange(key: string, offset: number, length: number): Promise<Readable> {
  return withTimeout(minio.getPartialObject(bucket, key, offset, length), 'get')
}

export async function getBuffer(key: string): Promise<Buffer> {
  const stream = await withTimeout(minio.getObject(bucket, key), 'get')
  const parts: Buffer[] = []
  for await (const part of stream) parts.push(part as Buffer)
  return Buffer.concat(parts)
}

/** Writes the object, its metadata and its manifest. Returns the new ETag. */
export async function putWithManifest(key: string, bytes: Buffer, version: number): Promise<{ etag: string; manifest: Manifest }> {
  const manifest = buildManifest(bytes)
  const mBytes = Buffer.from(JSON.stringify(manifest))
  // Manifest first: an object is never visible without the manifest its hash points to.
  await withTimeout(minio.putObject(bucket, manifestKey(manifest.sha256), mBytes, mBytes.length, { 'Content-Type': 'application/json' }), 'put manifest')
  const res = await withTimeout(
    minio.putObject(bucket, key, bytes, bytes.length, {
      'Content-Type': 'application/octet-stream',
      'X-Amz-Meta-Sha256': manifest.sha256,
      'X-Amz-Meta-Version': String(version),
    }),
    'put',
  )
  return { etag: res.etag, manifest }
}

export async function getManifest(sha256: string): Promise<Manifest | null> {
  try {
    return JSON.parse((await getBuffer(manifestKey(sha256))).toString('utf8')) as Manifest
  } catch (err) {
    if (isNotFound(err)) return null
    throw err
  }
}

export async function listObjects(prefix: string): Promise<ObjectInfo[]> {
  const out: ObjectInfo[] = []
  const stream = minio.listObjectsV2(bucket, prefix, true)
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      stream.on('data', (o) => {
        if (!o.name || o.name.startsWith('__manifests/')) return
        out.push({ key: o.name, size: o.size ?? 0, etag: o.etag ?? '', sha256: null, version: 0, lastModified: o.lastModified ? new Date(o.lastModified).toISOString() : '' })
      })
      stream.on('end', () => resolve())
      stream.on('error', reject)
    }),
    'list',
  )
  return out
}

/**
 * A new version of an object: same size, different bytes (a stamp at the
 * start and in the middle), so a reader spliced across the change gets bytes
 * that match neither version.
 */
export async function mutateObject(key: string): Promise<{ etag: string; version: number; sha256: string }> {
  const info = await statObject(key)
  if (!info) throw Object.assign(new Error('not found'), { code: 'NotFound' })
  const bytes = await getBuffer(key)
  const version = info.version + 1
  const stamp = Buffer.alloc(Math.min(4096, bytes.length))
  const text = Buffer.from(`version ${version} written ${new Date().toISOString()} `)
  for (let i = 0; i < stamp.length; i++) stamp[i] = text[i % text.length]
  stamp.copy(bytes, 0)
  stamp.copy(bytes, Math.max(0, Math.min(bytes.length - stamp.length, Math.floor(bytes.length / 2))))
  const { etag, manifest } = await putWithManifest(key, bytes, version)
  return { etag, version, sha256: manifest.sha256 }
}
