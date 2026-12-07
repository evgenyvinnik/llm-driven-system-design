/**
 * Rack-aware tree fan-out.
 *
 * The first host of each rack is its leader. The origin feeds one leader, and
 * leaders form a k-ary tree among themselves (the only cross-rack edges);
 * inside each rack, members form a k-ary tree under their leader. A host
 * fetches only from its parent, in chunk order, as soon as the parent has the
 * chunk, so chunks stream down the tree in a pipeline.
 *
 * Origin egress is exactly one copy and cross-rack traffic is one copy per
 * rack, but an interior node's upload is split between its children and a
 * slow interior node slows its whole subtree. A dead or banned parent is
 * skipped: the child reattaches to the nearest live ancestor.
 * @module strategies/tree
 */
import { ORIGIN, type Assignment, type AssignRequest, type DistributionPolicy, type Rng, type Strategy, type SwarmSnapshot } from './types.js'

export function buildTree(hosts: { id: string; rack: string }[], fanout: number): Map<string, string> {
  const k = Math.max(1, fanout)
  const byRack = new Map<string, string[]>()
  for (const h of [...hosts].sort((a, b) => a.id.localeCompare(b.id))) byRack.set(h.rack, [...(byRack.get(h.rack) ?? []), h.id])
  const racks = [...byRack.keys()].sort()
  const parent = new Map<string, string>()
  const leaders = racks.map((r) => byRack.get(r)![0])
  leaders.forEach((id, i) => parent.set(id, i === 0 ? ORIGIN : leaders[Math.floor((i - 1) / k)]))
  for (const r of racks) {
    const members = byRack.get(r)!
    members.forEach((id, j) => {
      if (j > 0) parent.set(id, members[Math.floor((j - 1) / k)])
    })
  }
  return parent
}

export function treeDepth(tree: Map<string, string>): number {
  let max = 0
  for (const id of tree.keys()) {
    let d = 0
    let p: string | undefined = id
    while (p && p !== ORIGIN && d < 64) {
      p = tree.get(p)
      d++
    }
    max = Math.max(max, d)
  }
  return max
}

/** Nearest ancestor that is live and not banned; the origin at the top. */
export function effectiveParent(id: string, tree: Map<string, string>, usable: (id: string) => boolean): string {
  let p = tree.get(id)
  let guard = 0
  while (p && p !== ORIGIN && !usable(p) && guard++ < 64) p = tree.get(p)
  return p ?? ORIGIN
}

export const treeFanout: Strategy = {
  name: 'tree',
  assign(s: SwarmSnapshot, req: AssignRequest, p: DistributionPolicy, _rng: Rng): Assignment[] {
    const me = s.peers.find((x) => x.id === req.requester)
    if (!me || req.want <= 0 || !s.tree) return []
    const peers = new Map(s.peers.map((x) => [x.id, x]))
    const usable = (id: string) => !!peers.get(id)?.live && !peers.get(id)?.banned
    const parentId = effectiveParent(me.id, s.tree, usable)
    const parent = parentId === ORIGIN ? null : peers.get(parentId)!
    let originUploads = s.originUploads
    const out: Assignment[] = []
    for (let c = 0; c < s.chunkCount && out.length < req.want; c++) {
      if (me.have.has(c) || req.inflight.has(c)) continue
      const excluded = req.exclude.get(c)
      if (parent && parent.have.has(c) && !excluded?.has(parent.id)) {
        out.push({ chunk: c, source: parent.id })
      } else if (!parent && !excluded?.has(ORIGIN) && originUploads < p.originConcurrency) {
        originUploads++
        out.push({ chunk: c, source: ORIGIN })
      } else if (excluded && excluded.size > 0) {
        // The parent served this chunk corrupt: repair it from any other holder, rack-mates first.
        const alt = s.peers
          .filter((x) => x.id !== me.id && usable(x.id) && x.have.has(c) && !excluded.has(x.id))
          .sort((a, b) => Number(b.rack === me.rack) - Number(a.rack === me.rack) || a.uploads - b.uploads)[0]
        if (alt) out.push({ chunk: c, source: alt.id })
        else if (!excluded.has(ORIGIN)) out.push({ chunk: c, source: ORIGIN })
      }
    }
    return out
  },
}
