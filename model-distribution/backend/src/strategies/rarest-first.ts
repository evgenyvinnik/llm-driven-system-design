/**
 * Rack-aware rarest-first.
 *
 * Chunks the requester lacks split into two lists: "local" (a live rack-mate
 * has it) and "remote" (it must cross the core, from another rack or the
 * origin). Each list is sorted by fleet-wide availability, rarest first, so a
 * chunk held by one host is copied before it can be lost with that host.
 *
 * Per request the host gets at most one remote chunk while local work exists,
 * and a remote chunk already being pulled into the rack by a rack-mate is
 * skipped (a stuck pull frees up when its assignment expires). Each rack then pulls roughly one copy over its uplink and spreads it
 * internally, which is what keeps cross-rack bytes near (racks - 1) copies.
 * Sources are the least-loaded holders, capped at maxUploadsPerPeer.
 * @module strategies/rarest-first
 */
import { ORIGIN, originAllowed, type Assignment, type AssignRequest, type DistributionPolicy, type PeerState, type Rng, type Strategy, type SwarmSnapshot } from './types.js'

export const rarestFirst: Strategy = {
  name: 'rarest-first',
  assign(s: SwarmSnapshot, req: AssignRequest, p: DistributionPolicy, rng: Rng): Assignment[] {
    const me = s.peers.find((x) => x.id === req.requester)
    if (!me || req.want <= 0) return []
    const others = s.peers.filter((x) => x.id !== me.id && x.live && !x.banned)
    const availability = new Int32Array(s.chunkCount)
    for (const peer of others) for (let c = 0; c < s.chunkCount; c++) if (peer.have.has(c)) availability[c]++

    const uploads = new Map(others.map((x) => [x.id, x.uploads]))
    let originUploads = s.originUploads
    const originInFlight = new Map(s.originInFlight)
    const rackInFlight = s.rackInFlight.get(me.rack) ?? new Set<number>()
    const tiebreak = new Map<number, number>()
    const order = (a: number, b: number) => availability[a] - availability[b] || tiebreak.get(a)! - tiebreak.get(b)!

    const local: number[] = []
    const remote: number[] = []
    for (let c = 0; c < s.chunkCount; c++) {
      if (me.have.has(c) || req.inflight.has(c)) continue
      tiebreak.set(c, rng())
      const inRack = others.some((x) => x.rack === me.rack && x.have.has(c) && !req.exclude.get(c)?.has(x.id))
      ;(inRack ? local : remote).push(c)
    }
    local.sort(order)
    remote.sort(order)

    const pickPeer = (chunk: number, sameRack: boolean): string | null => {
      let best: PeerState | null = null
      for (const x of others) {
        if ((x.rack === me.rack) !== sameRack || !x.have.has(chunk) || req.exclude.get(chunk)?.has(x.id)) continue
        if ((uploads.get(x.id) ?? 0) >= p.maxUploadsPerPeer) continue
        if (!best || uploads.get(x.id)! < uploads.get(best.id)!) best = x
      }
      if (!best) return null
      uploads.set(best.id, uploads.get(best.id)! + 1)
      return best.id
    }
    const pickRemote = (chunk: number): string | null => {
      const peer = pickPeer(chunk, false)
      if (peer) return peer
      if (originUploads < p.originConcurrency && originAllowed({ ...s, originInFlight }, req, p, chunk, availability[chunk])) {
        originUploads++
        originInFlight.set(chunk, (originInFlight.get(chunk) ?? 0) + 1)
        return ORIGIN
      }
      return null
    }

    const out: Assignment[] = []
    const taken = new Set<number>()
    const add = (chunk: number, source: string | null) => {
      if (source) {
        out.push({ chunk, source })
        taken.add(chunk)
      }
    }
    // 1. One remote chunk the rack doesn't have and nobody in the rack is already pulling.
    let crossUsed = 0
    for (const c of remote) {
      if (out.length >= req.want || crossUsed >= p.maxCrossRackPerRequest) break
      if (rackInFlight.has(c)) continue
      const src = pickRemote(c)
      if (src) crossUsed++
      add(c, src)
    }
    // 2. In-rack work, rarest first.
    for (const c of local) {
      if (out.length >= req.want) break
      add(c, pickPeer(c, true))
    }
    // 3. Still short: more remote chunks (the rack has nothing else to give).
    for (const c of remote) {
      if (out.length >= req.want) break
      if (taken.has(c) || rackInFlight.has(c)) continue
      add(c, pickRemote(c))
    }
    return out
  },
}
