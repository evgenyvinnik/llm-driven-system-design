import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { HostStore } from '../host/store.js'
import { Bitmap } from './bitmap.js'
import { sha256Hex } from './manifest.js'

const dirs: string[] = []
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

describe('bitmap', () => {
  it('sets, clears, counts and round-trips through base64', () => {
    const b = new Bitmap(13)
    ;[0, 5, 12].forEach((i) => b.set(i))
    b.set(99)
    expect(b.count()).toBe(3)
    b.clear(5)
    const back = Bitmap.fromBase64(b.toBase64(), 13)
    expect(back.indices()).toEqual([0, 12])
    expect(back.missing().length).toBe(11)
    expect(Bitmap.full(13).isComplete()).toBe(true)
  })
})

describe('resume from the persisted bitmap', () => {
  it('a new process sees exactly the verified chunks and fetches only the rest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'md-store-'))
    dirs.push(root)
    const store = new HostStore(root, 'h01')
    store.prepare('v1')
    const bitmap = new Bitmap(8)
    for (const i of [0, 1, 2, 5]) {
      await store.writeChunk('v1', i, Buffer.from(`chunk-${i}`))
      bitmap.set(i)
      store.persistBitmap('v1', bitmap)
    }
    // A chunk written but not committed to the bitmap (crash in between) is not trusted.
    await store.writeChunk('v1', 6, Buffer.from('chunk-6'))
    store.state.current = null
    store.saveState()

    const restarted = new HostStore(root, 'h01')
    const resumed = restarted.loadBitmap('v1', 8)
    expect(resumed.indices()).toEqual([0, 1, 2, 5])
    expect(resumed.missing()).toEqual([3, 4, 6, 7])
  })

  it('re-hash finds a chunk corrupted on disk after it was verified', async () => {
    const root = mkdtempSync(join(tmpdir(), 'md-store-'))
    dirs.push(root)
    const store = new HostStore(root, 'h02')
    store.prepare('v1')
    const chunks = [Buffer.from('aaaa'), Buffer.from('bbbb')]
    for (const [i, c] of chunks.entries()) await store.writeChunk('v1', i, c)
    store.corruptChunkOnDisk('v1', 1)
    const bad = await store.rehash('v1', {
      chunks: chunks.map((c, index) => ({ index, size: c.length, sha256: sha256Hex(c) })),
    } as never)
    expect(bad).toEqual([1])
  })
})
