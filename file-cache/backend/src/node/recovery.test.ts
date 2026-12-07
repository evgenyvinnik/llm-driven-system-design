import { afterEach, describe, expect, it, vi } from 'vitest'
vi.mock('../origin/blobstore.js', () => import('../origin/memory-blobstore.js'))
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import * as mem from '../origin/memory-blobstore.js'
import { buildSnapshot, StaticAcl } from './acl.js'
import { GRANTS, MB, NAMESPACES, sha, startOrigin, startNode, tempDir, until } from './test-harness.js'
import { signIdentity } from '../shared/identity.js'
import { alice, SECRET } from './test-harness.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c()
})

const get = (url: string, p: string, extra: Record<string, string> = {}) => fetch(`${url}/files/${p}`, { headers: { 'x-fc-identity': signIdentity(alice, SECRET, 60), ...extra } })

describe('crash recovery', () => {
  it('rebuilds the index, deletes orphaned temp and object files, and serves nothing half-written', async () => {
    mem.__reset()
    const origin = await startOrigin(4 * MB)
    cleanup.push(origin.close)
    const dir = await tempDir()
    cleanup.push(() => fsp.rm(dir, { recursive: true, force: true }))
    const acl = new StaticAcl(buildSnapshot(1, NAMESPACES, GRANTS))
    const a = await mem.putWithManifest('tenant-a/a.bin', Buffer.alloc(300 * 1024, 1), 1)
    await mem.putWithManifest('tenant-a/b.bin', Buffer.alloc(200 * 1024, 2), 1)
    const big = Buffer.alloc(6 * MB, 3)
    await mem.putWithManifest('tenant-a/big.bin', big, 1)

    const first = await startNode(origin.url, acl, { dir })
    await (await get(first.url, 'tenant-a/a.bin')).arrayBuffer()
    await (await get(first.url, 'tenant-a/b.bin')).arrayBuffer()
    // Start a slow fill and "crash" in the middle of it: the temp file is on disk, never committed.
    const inflight = get(first.url, 'tenant-a/big.bin').then((r) => r.arrayBuffer()).catch(() => null)
    await until(() => readdirSync(path.join(dir, 'tmp')).length === 1 && [...first.node.fills.values()].some((f) => f.bytesWritten > MB), 15000, 'fill in progress')
    await first.close()
    await inflight
    // Plant the other crash leftovers: a renamed-but-unjournaled object, and a journaled entry whose file is gone.
    mkdirSync(path.join(dir, 'objects', 'ff'), { recursive: true })
    writeFileSync(path.join(dir, 'objects', 'ff', 'ffff-orphan'), 'half a file')
    appendFileSync(
      path.join(dir, 'journal.log'),
      JSON.stringify({ op: 'commit', id: 'gone-1', key: 'tenant-a/gone.bin@x', ns: 'tenant-a', path: 'gone.bin', etag: 'x', sha256: 'y', size: 10, createdAt: 1, validatedAt: 1, lastAccess: 1, pinned: false, superseded: false }) + '\n{"op":"commit","id":"tor',
    )
    writeFileSync(path.join(dir, 'tmp', 'stray.part'), 'partial')

    const second = await startNode(origin.url, acl, { dir })
    cleanup.push(second.close)
    const r = second.node.recovery!
    expect(r.entries).toHaveLength(2)
    expect(r.tempFilesRemoved).toBeGreaterThanOrEqual(2)
    expect(r.orphanFilesRemoved).toBe(1)
    expect(r.missingDropped).toBe(1)
    expect(r.tornRecords).toBe(1)
    expect(readdirSync(path.join(dir, 'tmp'))).toEqual([])
    expect(existsSync(path.join(dir, 'objects', 'ff', 'ffff-orphan'))).toBe(false)

    const hit = await get(second.url, 'tenant-a/a.bin')
    expect(hit.headers.get('x-cache')).toBe('HIT')
    expect(hit.headers.get('x-content-sha256')).toBe(a.manifest.sha256)
    expect(sha(Buffer.from(await hit.arrayBuffer()))).toBe(a.manifest.sha256)
    // The interrupted file is refetched in full, not resumed from the half-written temp file.
    const again = await get(second.url, 'tenant-a/big.bin')
    expect(again.headers.get('x-cache')).toBe('MISS')
    expect(sha(Buffer.from(await again.arrayBuffer()))).toBe(sha(big))
  })

  it('an entry evicted while being read when the node died is deleted at startup', async () => {
    mem.__reset()
    const origin = await startOrigin()
    cleanup.push(origin.close)
    const dir = await tempDir()
    cleanup.push(() => fsp.rm(dir, { recursive: true, force: true }))
    const acl = new StaticAcl(buildSnapshot(1, NAMESPACES, GRANTS))
    await mem.putWithManifest('tenant-a/e.bin', Buffer.alloc(100 * 1024, 7), 1)
    const n1 = await startNode(origin.url, acl, { dir })
    await (await get(n1.url, 'tenant-a/e.bin')).arrayBuffer()
    const entry = [...n1.node.store.entries.values()][0]
    entry.refCount = 1 // a reader holds it
    n1.node.evict(entry.id)
    await n1.close() // crash before the reader released it: evict journaled, free not
    const n2 = await startNode(origin.url, acl, { dir })
    cleanup.push(n2.close)
    expect(n2.node.recovery!.evictedFreed).toBe(1)
    expect(existsSync(entry.file)).toBe(false)
    expect(n2.node.recovery!.entries).toHaveLength(0)
  })
})
