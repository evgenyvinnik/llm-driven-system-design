/**
 * The signed manifest: the version, every chunk's size and SHA-256, and a root
 * hash over the chunk hashes, signed with Ed25519 by the release service.
 *
 * Hosts pin the public key at provisioning, never fetch it from the tracker,
 * and verify the signature before fetching a single chunk. After that, every
 * chunk is checked against its hash on arrival, so no peer, tracker or origin
 * has to be trusted for integrity.
 * @module domain/manifest
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'

export interface ChunkEntry {
  index: number
  size: number
  sha256: string
}

export interface ManifestMetadata {
  kind: 'release' | 'experiment'
  notes?: string
  /**
   * Demo device: a release whose model "loads but answers badly". The host's
   * health check sees this error rate after activating it. It is inside the
   * signed manifest because it stands for the payload's content.
   */
  healthFault?: { errorRate: number } | null
}

export interface Manifest {
  schema: 1
  version: string
  artifact: string
  createdAt: string
  fileSize: number
  chunkSize: number
  chunkCount: number
  hashAlgorithm: 'sha256'
  rootHash: string
  chunks: ChunkEntry[]
  metadata: ManifestMetadata
}

export interface SignedManifest {
  manifest: Manifest
  keyId: string
  /** base64 Ed25519 signature over canonicalJson(manifest). */
  signature: string
}

export type VerifyFailure = 'malformed' | 'unknown_key' | 'bad_signature' | 'root_hash_mismatch'
export type VerifyResult = { ok: true } | { ok: false; reason: VerifyFailure }

/** JSON with object keys sorted at every level, so the signed bytes are reproducible. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export function rootHashOf(chunks: ChunkEntry[]): string {
  const h = createHash('sha256')
  for (const c of chunks) h.update(c.sha256)
  return h.digest('hex')
}

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

export function privateKeyFromSeed(seedHex: string): KeyObject {
  const seed = Buffer.from(seedHex, 'hex')
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes of hex')
  return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' })
}

/** Raw 32-byte public key, base64: the form hosts are provisioned with. */
export function publicKeyBase64(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' }) as { x: string }
  return Buffer.from(jwk.x, 'base64url').toString('base64')
}

export function publicKeyFromBase64(raw: string): KeyObject {
  const x = Buffer.from(raw, 'base64').toString('base64url')
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' })
}

export function signManifest(manifest: Manifest, privateKey: KeyObject, keyId: string): SignedManifest {
  const signature = sign(null, Buffer.from(canonicalJson(manifest)), privateKey).toString('base64')
  return { manifest, keyId, signature }
}

function isWellFormed(m: Manifest | undefined): m is Manifest {
  if (!m || m.schema !== 1 || typeof m.version !== 'string' || !Array.isArray(m.chunks)) return false
  if (m.chunks.length !== m.chunkCount || m.chunkCount < 1) return false
  let total = 0
  for (let i = 0; i < m.chunks.length; i++) {
    const c = m.chunks[i]
    if (c.index !== i || !/^[0-9a-f]{64}$/.test(c.sha256) || c.size < 1 || c.size > m.chunkSize) return false
    total += c.size
  }
  return total === m.fileSize
}

/**
 * Checks the envelope against the pinned keys. Signature first, then the root
 * hash, so a host never acts on a manifest it cannot attribute to the release
 * service.
 */
export function verifySignedManifest(env: SignedManifest | undefined, trustedKeys: Record<string, KeyObject>): VerifyResult {
  if (!env || typeof env.signature !== 'string' || typeof env.keyId !== 'string') return { ok: false, reason: 'malformed' }
  const key = trustedKeys[env.keyId]
  if (!key) return { ok: false, reason: 'unknown_key' }
  let valid: boolean
  try {
    valid = verify(null, Buffer.from(canonicalJson(env.manifest)), key, Buffer.from(env.signature, 'base64'))
  } catch {
    valid = false
  }
  if (!valid) return { ok: false, reason: 'bad_signature' }
  if (!isWellFormed(env.manifest)) return { ok: false, reason: 'malformed' }
  if (rootHashOf(env.manifest.chunks) !== env.manifest.rootHash) return { ok: false, reason: 'root_hash_mismatch' }
  return { ok: true }
}

export type ChunkCheck = { ok: true } | { ok: false; reason: 'out_of_range' | 'size_mismatch' | 'hash_mismatch' }

export function verifyChunk(manifest: Manifest, index: number, data: Buffer): ChunkCheck {
  const entry = manifest.chunks[index]
  if (!entry) return { ok: false, reason: 'out_of_range' }
  if (data.length !== entry.size) return { ok: false, reason: 'size_mismatch' }
  if (sha256Hex(data) !== entry.sha256) return { ok: false, reason: 'hash_mismatch' }
  return { ok: true }
}

/** A copy of the envelope with one chunk hash changed and the old signature kept: what a forged manifest looks like. */
export function forgeManifest(env: SignedManifest): SignedManifest {
  const chunks = env.manifest.chunks.map((c, i) => (i === 0 ? { ...c, sha256: sha256Hex(`forged:${c.sha256}`) } : c))
  return { ...env, manifest: { ...env.manifest, chunks, rootHash: rootHashOf(chunks) } }
}
