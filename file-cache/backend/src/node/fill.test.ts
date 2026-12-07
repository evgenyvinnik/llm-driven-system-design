import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../origin/blobstore.js', () => import('../origin/memory-blobstore.js'))
import { readdirSync } from 'node:fs'
import { MB, readBody, sha, sleep, startHarness, until, type Harness } from './test-harness.js'

let h: Harness
afterEach(async () => {
  await h?.close()
})

describe('single-flight fills', () => {
  it('N concurrent misses make one origin fetch and every reader gets the right bytes', async () => {
    h = await startHarness({ bandwidthBps: 8 * MB })
    const bytes = await h.put('tenant-a/m.bin', 4 * MB)
    const results = await Promise.all(Array.from({ length: 6 }, () => h.getBody('tenant-a/m.bin')))
    for (const r of results) {
      expect(r.res.status).toBe(200)
      expect(sha(r.body)).toBe(sha(bytes))
    }
    const statuses = results.map((r) => r.res.headers.get('x-cache')).sort()
    expect(statuses).toEqual(['COALESCED', 'COALESCED', 'COALESCED', 'COALESCED', 'COALESCED', 'MISS'])
    expect(h.origin.stats.fetchesByPath.get('tenant-a/m.bin')).toBe(1)
    const again = await h.getBody('tenant-a/m.bin')
    expect(again.res.headers.get('x-cache')).toBe('HIT')
  })

  it('readers stream verified bytes from the fill in progress, including Range reads', async () => {
    h = await startHarness({ bandwidthBps: 3 * MB })
    const bytes = await h.put('tenant-a/s.bin', 4 * MB)
    const first = h.getBody('tenant-a/s.bin')
    await until(() => [...h.node.fills.values()].some((f) => f.verifiedBytes >= 2 * MB), 15000, 'two verified blocks')
    const range = await h.getBody('tenant-a/s.bin', undefined, { range: 'bytes=1000-1999999' })
    const fill = [...h.node.fills.values()][0]
    expect(fill?.state).toBe('running') // answered before the download finished
    expect(range.res.status).toBe(206)
    expect(range.res.headers.get('x-cache')).toBe('COALESCED')
    expect(range.res.headers.get('content-range')).toBe(`bytes 1000-1999999/${4 * MB}`)
    expect(range.body.equals(bytes.subarray(1000, 2000000))).toBe(true)
    // A range past what is verified waits for it, then is served from the same fill.
    const tail = await h.getBody('tenant-a/s.bin', undefined, { range: 'bytes=-1000' })
    expect(tail.body.equals(bytes.subarray(bytes.length - 1000))).toBe(true)
    expect(sha((await first).body)).toBe(sha(bytes))
    expect(h.origin.stats.fetchesByPath.get('tenant-a/s.bin')).toBe(1)
  })

  it('one reader cancelling does not cancel the fill for the others', async () => {
    h = await startHarness({ bandwidthBps: 4 * MB })
    const bytes = await h.put('tenant-a/c.bin', 4 * MB)
    const ac = new AbortController()
    const quitter = h.get('tenant-a/c.bin', undefined, {}, ac.signal).then(async (res) => {
      const reader = res.body!.getReader()
      await reader.read()
      ac.abort()
    })
    const stayers = Array.from({ length: 2 }, () => h.getBody('tenant-a/c.bin'))
    await quitter.catch(() => undefined)
    for (const s of await Promise.all(stayers)) expect(sha(s.body)).toBe(sha(bytes))
    expect(h.node.stats.fillsCommitted).toBe(1)
    expect(h.origin.stats.fetchesByPath.get('tenant-a/c.bin')).toBe(1)
  })
})

describe('verified fills', () => {
  it('a truncated body fails every waiter (clean error or a cut stream), leaves nothing, and the next request refetches', async () => {
    h = await startHarness({ bandwidthBps: 6 * MB })
    const bytes = await h.put('tenant-a/t.bin', 4 * MB)
    h.origin.chaos.arm('truncate', 1, 't.bin')
    const outcomes = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const res = await h.get('tenant-a/t.bin')
        if (res.status !== 200) return `status-${res.status}`
        return readBody(res).then(
          (b) => (b.length === bytes.length ? 'complete' : 'short'),
          () => 'cut',
        )
      }),
    )
    expect(outcomes).not.toContain('complete')
    expect(outcomes.every((o) => o === 'cut' || o === 'status-502')).toBe(true)
    await until(() => h.node.fills.size === 0, 10000, 'fill cleanup')
    expect(h.node.stats.fillsFailed['short-body'] ?? h.node.stats.fillsFailed['origin-stream']).toBe(1)
    await until(() => readdirSync(`${h.dir}/tmp`).length === 0, 10000, 'temp file removed')
    expect(h.node.store.usedBytes).toBe(0)
    const retry = await h.getBody('tenant-a/t.bin')
    expect(retry.res.headers.get('x-cache')).toBe('MISS')
    expect(sha(retry.body)).toBe(sha(bytes))
    expect(h.origin.stats.fetchesByPath.get('tenant-a/t.bin')).toBe(2)
  })

  it('a wrong Content-Length is rejected before any byte is served (manifest size check)', async () => {
    h = await startHarness()
    await h.put('tenant-a/w.bin', 3 * MB)
    h.origin.chaos.arm('wrongLength', 1, 'w.bin')
    const res = await h.get('tenant-a/w.bin')
    expect(res.status).toBe(502)
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('FILL_FAILED')
    expect(h.node.stats.fillsFailed['size-mismatch']).toBe(1)
  })

  it('a small file with a consistent but wrong length fails the whole-file hash check', async () => {
    h = await startHarness()
    await h.put('tenant-a/small.bin', 200 * 1024)
    h.origin.chaos.arm('wrongLength', 1, 'small.bin')
    const res = await h.get('tenant-a/small.bin')
    expect(res.status).toBe(502)
    expect(h.node.stats.fillsFailed['sha256']).toBe(1)
    expect((await h.getBody('tenant-a/small.bin')).res.status).toBe(200)
  })

  it('an ETag change mid-download fails at the first spliced block; the retry fetches the new version', async () => {
    h = await startHarness({ bandwidthBps: 8 * MB })
    await h.put('tenant-a/e.bin', 4 * MB)
    h.origin.chaos.arm('etagChange', 1, 'e.bin')
    const res = await h.get('tenant-a/e.bin')
    const outcome = res.status === 200 ? await readBody(res).then(() => 'complete', () => 'cut') : `status-${res.status}`
    expect(outcome).not.toBe('complete')
    expect(h.node.stats.fillsFailed['block-hash']).toBe(1)
    await sleep(50)
    const retry = await h.getBody('tenant-a/e.bin')
    const { __get } = await import('../origin/memory-blobstore.js')
    expect(sha(retry.body)).toBe(sha(__get('tenant-a/e.bin')!))
    expect(retry.res.headers.get('x-cache')).toBe('MISS')
  })

  it('an origin 500 fails the request cleanly and is retried on the next one', async () => {
    h = await startHarness()
    await h.put('tenant-b/x.bin', 64 * 1024)
    h.origin.chaos.arm('error500', 1, null)
    expect((await h.get('tenant-b/x.bin', (await import('./test-harness.js')).bob)).status).toBe(502)
    expect((await h.get('tenant-b/x.bin', (await import('./test-harness.js')).bob)).status).toBe(200)
  })
})
