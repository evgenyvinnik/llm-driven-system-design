import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../origin/blobstore.js', () => import('../origin/memory-blobstore.js'))
import * as mem from '../origin/memory-blobstore.js'
import { signIdentity, verifyIdentity } from '../shared/identity.js'
import { buildSnapshot } from './acl.js'
import { alice, bob, GRANTS, MB, NAMESPACES, SECRET, sha, startHarness, until, type Harness } from './test-harness.js'

let h: Harness
afterEach(async () => {
  await h?.close()
})

describe('mutable origin', () => {
  it('revalidates with If-None-Match (304) once max-age has passed', async () => {
    h = await startHarness()
    await h.put('fast/a.bin', 100 * 1024)
    expect((await h.getBody('fast/a.bin')).res.headers.get('x-cache')).toBe('MISS')
    expect((await h.getBody('fast/a.bin')).res.headers.get('x-cache')).toBe('REVALIDATED')
    expect(h.origin.stats.notModified).toBe(1)
    expect(h.origin.stats.fetchesByPath.get('fast/a.bin')).toBe(1)
  })

  it('a new version gets a new key; readers of the old version finish on the old bytes', async () => {
    h = await startHarness({ budgetMb: 128 })
    const v1 = await h.put('fast/model.bin', 24 * MB)
    const first = await h.getBody('fast/model.bin')
    const etag1 = first.res.headers.get('etag')!
    const oldReader = await h.slowReader('fast/model.bin')
    await mem.mutateObject('fast/model.bin')
    const v2 = mem.__get('fast/model.bin')!
    const second = await h.getBody('fast/model.bin')
    expect(second.res.headers.get('x-cache')).toBe('MISS')
    expect(second.res.headers.get('etag')).not.toBe(etag1)
    expect(sha(second.body)).toBe(sha(v2))
    expect(sha(await oldReader.resume())).toBe(sha(v1))
    // The old version is superseded but still addressable by If-Match until evicted.
    const pinnedOld = await h.getBody('fast/model.bin', alice, { 'if-match': etag1 })
    expect(pinnedOld.res.status).toBe(200)
    expect(sha(pinnedOld.body)).toBe(sha(v1))
    const old = [...h.node.store.entries.values()].find((e) => `"${e.etag}"` === etag1)!
    expect(old.superseded).toBe(true)
    expect((await h.get('fast/model.bin', alice, { 'if-match': '"nope"' })).status).toBe(412)
  })
})

describe('stale-if-error is a per-namespace policy', () => {
  it('serves stale with headers where allowed, and errors where not', async () => {
    h = await startHarness()
    await h.put('fast/f.bin', 50 * 1024)
    await h.put('strict/s.bin', 50 * 1024)
    await h.getBody('fast/f.bin')
    await h.getBody('strict/s.bin')
    h.origin.chaos.arm('outage', 10, null)
    const stale = await h.getBody('fast/f.bin')
    expect(stale.res.status).toBe(200)
    expect(stale.res.headers.get('x-cache')).toBe('STALE')
    expect(stale.res.headers.get('warning')).toContain('111')
    expect(stale.res.headers.get('x-cache-stale-seconds')).not.toBeNull()
    expect(stale.res.headers.get('x-cache-policy')).toBe('max-age=0, stale-if-error=600')
    const refused = await h.get('strict/s.bin')
    expect(refused.status).toBe(502)
    expect(await refused.json()).toMatchObject({ error: { code: 'ORIGIN_UNAVAILABLE', staleAvailable: true } })
    await h.put('fast/cold.bin', 1000)
    expect((await h.get('fast/cold.bin')).status).toBe(502) // nothing cached to fall back on
    expect(h.node.stats.requests.STALE).toBe(1)
    expect(h.node.stats.staleRefused).toBe(1)
  })
})

describe('authorization at the cache', () => {
  it('denies a cross-tenant read of a hot cached file', async () => {
    h = await startHarness()
    await h.put('tenant-a/hot.bin', 64 * 1024)
    for (let i = 0; i < 3; i++) await h.getBody('tenant-a/hot.bin')
    const res = await h.get('tenant-a/hot.bin', bob)
    expect(res.status).toBe(403)
    expect(res.headers.get('x-cache')).toBe('DENIED')
    expect(h.node.stats.requests.DENIED).toBe(1)
    expect(h.node.accessLog.latest(1)[0]).toMatchObject({ user: 'bob', cache: 'DENIED', status: 403, bytes: 0 })
  })

  it('a revocation cuts off streams in flight and denies the next request', async () => {
    h = await startHarness({ budgetMb: 128 })
    await h.put('tenant-a/long.bin', 24 * MB)
    await h.getBody('tenant-a/long.bin')
    const reader = await h.slowReader('tenant-a/long.bin')
    h.acl.set(buildSnapshot(2, NAMESPACES, GRANTS.filter((g) => g.namespace !== 'tenant-a')))
    await expect(reader.resume()).rejects.toThrow()
    expect(h.node.stats.revokedStreams).toBe(1)
    expect((await h.get('tenant-a/long.bin')).status).toBe(403)
  })

  it('requires a valid signed identity', async () => {
    h = await startHarness()
    await h.put('tenant-a/x.bin', 1000)
    const none = await fetch(`${h.url}/files/tenant-a/x.bin`)
    expect(none.status).toBe(401)
    const forged = signIdentity({ ...bob, role: 'admin' }, 'wrong-secret', 60)
    expect((await fetch(`${h.url}/files/tenant-a/x.bin`, { headers: { 'x-fc-identity': forged } })).status).toBe(401)
    expect(verifyIdentity(signIdentity(alice, SECRET, -1), SECRET)).toBeNull() // expired
    const token = signIdentity(alice, SECRET, 60)
    const tampered = token.replace(/^[^.]+/, Buffer.from(JSON.stringify({ ...alice, role: 'admin', exp: 9e9 })).toString('base64url'))
    expect(verifyIdentity(tampered, SECRET)).toBeNull()
  })

  it('rejects path traversal', async () => {
    h = await startHarness()
    expect((await h.get('tenant-a/..%2F..%2Fetc/passwd')).status).toBeGreaterThanOrEqual(400)
    await until(() => true)
  })
})
