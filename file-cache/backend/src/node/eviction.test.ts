import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../origin/blobstore.js', () => import('../origin/memory-blobstore.js'))
import { existsSync } from 'node:fs'
import { MB, sha, startHarness, until, type Harness } from './test-harness.js'

let h: Harness
afterEach(async () => {
  await h?.close()
})

describe('evicting a file in use', () => {
  it('keeps the file readable for its reader, takes no new readers, and frees space only after', async () => {
    h = await startHarness({ budgetMb: 128 })
    const bytes = await h.put('tenant-a/big.bin', 24 * MB)
    await h.getBody('tenant-a/big.bin') // fill and commit
    const entry = [...h.node.store.entries.values()][0]
    const reader = await h.slowReader('tenant-a/big.bin')
    await until(() => entry.refCount === 1, 10000, 'reader holding a reference')

    expect(h.node.evict(entry.id)).toBe(true)
    expect(entry.state).toBe('evicting')
    expect(h.node.store.pendingFreeBytes).toBe(24 * MB)
    expect(h.node.store.residentBytes).toBe(0)
    expect(h.node.store.usedBytes).toBe(24 * MB) // still accounted
    expect(existsSync(entry.file)).toBe(true) // never truncated or deleted under the reader

    // A new request does not join the evicted entry: it is a fresh miss with a new file.
    const fresh = await h.getBody('tenant-a/big.bin')
    expect(fresh.res.headers.get('x-cache')).toBe('MISS')
    const newer = [...h.node.store.entries.values()].find((e) => e.id !== entry.id)!
    expect(newer.file).not.toBe(entry.file)

    const body = await reader.resume()
    expect(sha(body)).toBe(sha(bytes))
    await until(() => h.node.store.pendingFreeBytes === 0, 10000, 'space released')
    expect(existsSync(entry.file)).toBe(false)
    expect(h.node.store.entries.has(entry.id)).toBe(false)
  })

  it('pinned entries survive pressure; watermark eviction takes the rest', async () => {
    h = await startHarness({ budgetMb: 10, policy: 'lru', high: 0.9, low: 0.6 })
    await h.put('tenant-a/pinned.bin', 2 * MB)
    for (let i = 0; i < 6; i++) await h.put(`tenant-a/f${i}.bin`, 2 * MB)
    await h.getBody('tenant-a/pinned.bin')
    const pinned = [...h.node.store.entries.values()][0]
    expect(h.node.pin(pinned.id, true)).toBe(true)
    for (let i = 0; i < 6; i++) await h.getBody(`tenant-a/f${i}.bin`)
    await until(() => h.node.store.usedBytes <= 9 * MB, 10000, 'eviction under the budget')
    expect(pinned.state).toBe('complete')
    expect(h.node.store.findByKey(pinned.key)).toBe(pinned)
    const ev = h.node.store.evictions
    expect(ev.capacity + ev.admission).toBeGreaterThan(0)
    expect((await h.getBody('tenant-a/pinned.bin')).res.headers.get('x-cache')).toBe('HIT')
  })

  it('a file the admission filter rejects streams to its readers and is then deleted', async () => {
    h = await startHarness({ budgetMb: 8, policy: 'tinylfu' })
    const smalls = []
    for (let i = 0; i < 40; i++) smalls.push(await h.put(`tenant-a/s${i}.bin`, 150 * 1024))
    for (let r = 0; r < 3; r++) for (let i = 0; i < 40; i++) await h.getBody(`tenant-a/s${i}.bin`)
    const big = await h.put('tenant-a/scan.bin', 3 * MB)
    const before = h.node.store.residentBytes
    const res = await h.getBody('tenant-a/scan.bin')
    expect(sha(res.body)).toBe(sha(big))
    expect(res.res.headers.get('x-cache-admission')).toBe('bypass')
    await until(() => h.node.store.transientBytes === 0, 10000, 'transient file removed')
    expect(h.node.store.residentBytes).toBe(before)
    expect(h.node.store.admissionRejected).toBe(1)
    expect((await h.getBody('tenant-a/s0.bin')).res.headers.get('x-cache')).toBe('HIT')
  })
})
