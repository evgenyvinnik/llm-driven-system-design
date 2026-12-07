/**
 * The baseline: every host fetches every chunk from the origin. Its origin
 * egress is N copies and its time is N·F / Bo, which is what the peer
 * strategies are measured against.
 * @module strategies/origin-only
 */
import { ORIGIN, type Assignment, type AssignRequest, type DistributionPolicy, type Rng, type Strategy, type SwarmSnapshot } from './types.js'

export const originOnly: Strategy = {
  name: 'origin-only',
  assign(s: SwarmSnapshot, req: AssignRequest, _p: DistributionPolicy, _rng: Rng): Assignment[] {
    const me = s.peers.find((x) => x.id === req.requester)
    if (!me) return []
    const out: Assignment[] = []
    for (let c = 0; c < s.chunkCount && out.length < req.want; c++) {
      if (!me.have.has(c) && !req.inflight.has(c)) out.push({ chunk: c, source: ORIGIN })
    }
    return out
  },
}
