import { describe, expect, it } from 'vitest'
import { HashRing } from './ring.js'

const nodes = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `node-${i + 1}`, url: `http://n${i + 1}` }))
const keys = Array.from({ length: 6000 }, (_, i) => `tenant-a/configs/file-${i}.bin`)

describe('HashRing', () => {
  it('spreads keys roughly evenly with virtual nodes', () => {
    const ring = new HashRing(nodes(3), 128)
    const counts: Record<string, number> = {}
    for (const k of keys) counts[ring.owner(k)!.id] = (counts[ring.owner(k)!.id] ?? 0) + 1
    for (const c of Object.values(counts)) expect(Math.abs(c - 2000) / 2000).toBeLessThan(0.2)
    const shares = Object.values(ring.shares())
    expect(shares.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6)
  })

  it('a joining node takes about its share, only from others, and nothing else moves', () => {
    const before = new HashRing(nodes(3), 128)
    const after = new HashRing(nodes(4), 128)
    let moved = 0
    for (const k of keys) {
      const a = before.owner(k)!.id
      const b = after.owner(k)!.id
      if (a !== b) {
        moved++
        expect(b).toBe('node-4')
      }
    }
    expect(moved / keys.length).toBeGreaterThan(0.15)
    expect(moved / keys.length).toBeLessThan(0.35)
  })

  it('a leaving node moves only its own keys, each to its first successor', () => {
    const before = new HashRing(nodes(3), 128)
    const after = new HashRing(nodes(3).filter((n) => n.id !== 'node-2'), 128)
    for (const k of keys) {
      const prefs = before.preferenceList(k)
      if (prefs[0].id !== 'node-2') expect(after.owner(k)!.id).toBe(prefs[0].id)
      else expect(after.owner(k)!.id).toBe(prefs[1].id)
    }
  })

  it('preference lists are distinct and identical across ring instances', () => {
    const a = new HashRing(nodes(3), 64)
    const b = new HashRing([...nodes(3)].reverse(), 64)
    for (const k of keys.slice(0, 200)) {
      const pa = a.preferenceList(k).map((m) => m.id)
      expect(new Set(pa).size).toBe(3)
      expect(b.preferenceList(k).map((m) => m.id)).toEqual(pa)
    }
  })

  it('bounded load spills to the next node when the owner is over capacity', () => {
    const ring = new HashRing(nodes(3), 64)
    const key = keys[0]
    const prefs = ring.preferenceList(key)
    const loads = new Map([[prefs[0].id, 10], [prefs[1].id, 0], [prefs[2].id, 0]])
    expect(ring.boundedOwner(key, loads, 0.25)!.id).toBe(prefs[1].id)
    expect(ring.boundedOwner(key, new Map(), 0.25)!.id).toBe(prefs[0].id)
  })
})
