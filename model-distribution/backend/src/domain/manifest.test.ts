import { describe, expect, it } from 'vitest'
import {
  canonicalJson,
  forgeManifest,
  privateKeyFromSeed,
  publicKeyBase64,
  publicKeyFromBase64,
  rootHashOf,
  sha256Hex,
  signManifest,
  verifyChunk,
  verifySignedManifest,
  type Manifest,
} from './manifest.js'

const key = privateKeyFromSeed('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60')
const otherKey = privateKeyFromSeed('11'.repeat(32))
const trusted = { k1: publicKeyFromBase64(publicKeyBase64(key)) }

function manifest(): { m: Manifest; chunks: Buffer[] } {
  const chunks = [Buffer.from('alpha-chunk'), Buffer.from('bravo-chunk'), Buffer.from('tail')]
  const entries = chunks.map((c, index) => ({ index, size: c.length, sha256: sha256Hex(c) }))
  return {
    chunks,
    m: {
      schema: 1,
      version: 'v9',
      artifact: 'model-weights',
      createdAt: '2026-12-01T00:00:00.000Z',
      fileSize: chunks.reduce((s, c) => s + c.length, 0),
      chunkSize: 11,
      chunkCount: 3,
      hashAlgorithm: 'sha256',
      rootHash: rootHashOf(entries),
      chunks: entries,
      metadata: { kind: 'release' },
    },
  }
}

describe('signed manifest', () => {
  it('canonical JSON is independent of key order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { z: 1, y: 2 }], c: null } })).toBe(canonicalJson({ a: { c: null, d: [1, { y: 2, z: 1 }] }, b: 1 }))
  })

  it('verifies a manifest signed by the pinned key', () => {
    const env = signManifest(manifest().m, key, 'k1')
    expect(verifySignedManifest(env, trusted)).toEqual({ ok: true })
  })

  it('refuses a changed chunk hash even when the root hash is recomputed (forged)', () => {
    const env = forgeManifest(signManifest(manifest().m, key, 'k1'))
    expect(verifySignedManifest(env, trusted)).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('refuses a changed version string', () => {
    const env = signManifest(manifest().m, key, 'k1')
    expect(verifySignedManifest({ ...env, manifest: { ...env.manifest, version: 'v10' } }, trusted)).toEqual({ ok: false, reason: 'bad_signature' })
  })

  it('refuses a manifest signed by another key, and an unknown key id', () => {
    expect(verifySignedManifest(signManifest(manifest().m, otherKey, 'k1'), trusted)).toEqual({ ok: false, reason: 'bad_signature' })
    expect(verifySignedManifest(signManifest(manifest().m, key, 'k2'), trusted)).toEqual({ ok: false, reason: 'unknown_key' })
  })

  it('refuses a validly signed but inconsistent manifest', () => {
    const m = manifest().m
    const env = signManifest({ ...m, rootHash: sha256Hex('nope') }, key, 'k1')
    expect(verifySignedManifest(env, trusted)).toEqual({ ok: false, reason: 'root_hash_mismatch' })
    const sizes = signManifest({ ...m, fileSize: m.fileSize + 1 }, key, 'k1')
    expect(verifySignedManifest(sizes, trusted)).toEqual({ ok: false, reason: 'malformed' })
  })
})

describe('chunk verification', () => {
  it('accepts the right bytes and rejects a flipped byte, a short chunk and a bad index', () => {
    const { m, chunks } = manifest()
    expect(verifyChunk(m, 1, chunks[1])).toEqual({ ok: true })
    const bad = Buffer.from(chunks[1])
    bad[0] ^= 0xff
    expect(verifyChunk(m, 1, bad)).toEqual({ ok: false, reason: 'hash_mismatch' })
    expect(verifyChunk(m, 1, chunks[1].subarray(1))).toEqual({ ok: false, reason: 'size_mismatch' })
    expect(verifyChunk(m, 7, chunks[1])).toEqual({ ok: false, reason: 'out_of_range' })
  })
})
