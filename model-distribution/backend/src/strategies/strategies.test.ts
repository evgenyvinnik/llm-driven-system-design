import { describe, expect, it } from 'vitest'
import { Bitmap } from '../domain/bitmap.js'
import { buildTree, chooseSeeds, effectiveParent, getStrategy, ORIGIN, seededRng, treeDepth, type DistributionPolicy, type PeerState, type SwarmSnapshot } from './index.js'

const N = 8
function peer(id: string, rack: string, have: number[] = [], extra: Partial<PeerState> = {}): PeerState {
  const b = new Bitmap(N)
  have.forEach((i) => b.set(i))
  return { id, rack, live: true, banned: false, have: b, uploads: 0, ...extra }
}
function snap(peers: PeerState[], extra: Partial<SwarmSnapshot> = {}): SwarmSnapshot {
  return { chunkCount: N, peers, originUploads: 0, originInFlight: new Map(), rackInFlight: new Map(), ...extra }
}
const policy = (p: Partial<DistributionPolicy> = {}): DistributionPolicy => ({
  strategy: 'rarest-first',
  seeding: 'broad',
  seeds: [],
  maxUploadsPerPeer: 4,
  originConcurrency: 6,
  maxCrossRackPerRequest: 1,
  ...p,
})
const req = (requester: string, want = 3, extra: { inflight?: number[]; exclude?: [number, string[]][] } = {}) => ({
  requester,
  want,
  inflight: new Set(extra.inflight ?? []),
  exclude: new Map((extra.exclude ?? []).map(([c, s]) => [c, new Set(s)])),
})
const rarest = getStrategy('rarest-first')
const tree = getStrategy('tree')

describe('rarest-first', () => {
  it('picks the rarest in-rack chunk first and prefers a same-rack source', () => {
    const all = [0, 1, 2, 3, 4, 5, 6, 7]
    const s = snap([peer('a1', 'r1'), peer('a2', 'r1', [0, 1]), peer('a3', 'r1', [0]), peer('b1', 'r2', all)])
    const out = rarest.assign(s, req('a1', 2), policy(), seededRng(1))
    // One cross-rack pull of a chunk the rack lacks, then the rarest local chunk (1, held by two) from a rack-mate.
    expect(out.filter((a) => a.source === 'b1' && a.chunk >= 2)).toHaveLength(1)
    expect(out).toContainEqual({ chunk: 1, source: 'a2' })
  })

  it('pulls at most one chunk across racks per request while in-rack work exists, and skips chunks a rack-mate is already pulling', () => {
    const s = snap([peer('a1', 'r1'), peer('a2', 'r1', [0, 1, 2]), peer('b1', 'r2', [3, 4, 5, 6, 7])], { rackInFlight: new Map([['r1', new Set([3])]]) })
    const out = rarest.assign(s, req('a1', 3), policy(), seededRng(2))
    const cross = out.filter((a) => a.source === 'b1')
    expect(cross).toHaveLength(1)
    expect(cross[0].chunk).not.toBe(3)
  })

  it('broad seeding: the origin serves only chunks no peer holds, one copy in flight each', () => {
    const s = snap([peer('a1', 'r1'), peer('a2', 'r1', [0])], { originInFlight: new Map([[1, 1]]) })
    const out = rarest.assign(s, req('a1', 8), policy(), seededRng(3))
    const fromOrigin = out.filter((a) => a.source === ORIGIN).map((a) => a.chunk)
    expect(fromOrigin).not.toContain(0) // a peer has it
    expect(fromOrigin).not.toContain(1) // already in flight from the origin
    expect(fromOrigin.length).toBeGreaterThan(0)
  })

  it('few-fast seeding: only the seed hosts get chunks from the origin', () => {
    const s = snap([peer('a1', 'r1'), peer('b1', 'r2')])
    const p = policy({ seeding: 'few-fast', seeds: ['a1'] })
    expect(rarest.assign(s, req('b1', 3), p, seededRng(4))).toEqual([])
    expect(rarest.assign(s, req('a1', 3), p, seededRng(4)).every((a) => a.source === ORIGIN)).toBe(true)
  })

  it('never uses a banned peer, an excluded source or an overloaded one', () => {
    const s = snap([peer('a1', 'r1'), peer('a2', 'r1', [0], { banned: true }), peer('a3', 'r1', [1]), peer('a4', 'r1', [2], { uploads: 4 })])
    const out = rarest.assign(s, req('a1', 3, { exclude: [[1, ['a3']]] }), policy(), seededRng(5))
    expect(out.find((a) => a.source === 'a2' || a.source === 'a3' || a.source === 'a4')).toBeUndefined()
  })

  it('does not re-request chunks it has or is fetching', () => {
    const s = snap([peer('a1', 'r1', [0, 1]), peer('a2', 'r1', [0, 1, 2, 3])])
    const out = rarest.assign(s, req('a1', 5, { inflight: [2] }), policy({ originConcurrency: 0 }), seededRng(6))
    expect(out.map((a) => a.chunk).sort()).toEqual([3])
  })
})

describe('tree fan-out', () => {
  const hosts = ['h01', 'h02', 'h03', 'h04', 'h05', 'h06', 'h07', 'h08'].map((id, i) => ({ id, rack: `r${Math.floor(i / 4) + 1}` }))
  const t = buildTree(hosts, 2)

  it('is rack-aware: one origin edge, cross-rack edges only between rack leaders', () => {
    expect([...t.values()].filter((p) => p === ORIGIN)).toEqual([ORIGIN])
    expect(t.get('h01')).toBe(ORIGIN)
    expect(t.get('h05')).toBe('h01')
    for (const [child, parent] of t) {
      if (parent === ORIGIN || child === 'h05') continue
      expect(hosts.find((h) => h.id === parent)!.rack).toBe(hosts.find((h) => h.id === child)!.rack)
    }
    expect(treeDepth(t)).toBeGreaterThanOrEqual(3)
  })

  it('a child fetches in order, only what its parent already has', () => {
    const peers = hosts.map((h) => peer(h.id, h.rack, h.id === 'h01' ? [0, 1, 2] : []))
    const out = tree.assign(snap(peers, { tree: t }), req('h02', 5), policy({ strategy: 'tree' }), seededRng(7))
    expect(out).toEqual([
      { chunk: 0, source: 'h01' },
      { chunk: 1, source: 'h01' },
      { chunk: 2, source: 'h01' },
    ])
  })

  it('a dead parent is skipped: the child reattaches to the nearest live ancestor', () => {
    const parentOfH04 = t.get('h04')!
    const usable = (id: string) => id !== parentOfH04
    expect(effectiveParent('h04', t, usable)).toBe(t.get(parentOfH04))
  })

  it('a chunk the parent served corrupt is repaired from another holder', () => {
    const peers = hosts.map((h) => peer(h.id, h.rack, h.id === 'h01' || h.id === 'h03' ? [0] : []))
    const out = tree.assign(snap(peers, { tree: t }), req('h02', 1, { exclude: [[0, ['h01']]] }), policy({ strategy: 'tree' }), seededRng(8))
    expect(out).toEqual([{ chunk: 0, source: 'h03' }])
  })

  it('origin-only fetches everything from the origin', () => {
    const out = getStrategy('origin-only').assign(snap([peer('a1', 'r1'), peer('a2', 'r1', [0, 1, 2])]), req('a1', 3), policy({ strategy: 'origin-only' }), seededRng(9))
    expect(out.every((a) => a.source === ORIGIN)).toBe(true)
  })

  it('few-fast seeds land in different racks', () => {
    expect(chooseSeeds(hosts, 2)).toEqual(['h01', 'h05'])
  })
})
