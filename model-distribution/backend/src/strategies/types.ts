/**
 * The peer-selection interface. The tracker builds a snapshot of the swarm and
 * asks a strategy which chunks a host should fetch next and from whom. Both
 * strategies the brief names sit behind it, so experiments swap them by name.
 * @module strategies/types
 */
import type { Bitmap } from '../domain/bitmap.js'

export type StrategyName = 'rarest-first' | 'tree' | 'origin-only'
export type SeedingName = 'broad' | 'few-fast'

export const ORIGIN = 'origin'

export interface PeerState {
  id: string
  rack: string
  /** Heartbeating recently. */
  live: boolean
  banned: boolean
  have: Bitmap
  /** Uploads currently assigned to this peer. */
  uploads: number
}

export interface SwarmSnapshot {
  chunkCount: number
  peers: PeerState[]
  originUploads: number
  /** chunk → origin assignments in flight. */
  originInFlight: Map<number, number>
  /** rack → chunks currently being pulled into that rack from another rack or the origin. */
  rackInFlight: Map<string, Set<number>>
  /** child → parent ('origin' at the root), for the tree strategy. */
  tree?: Map<string, string>
}

export interface DistributionPolicy {
  strategy: StrategyName
  seeding: SeedingName
  /** Hosts the origin serves under few-fast seeding. */
  seeds: string[]
  maxUploadsPerPeer: number
  originConcurrency: number
  /** Cross-rack pulls per request while in-rack work exists. */
  maxCrossRackPerRequest: number
}

export interface AssignRequest {
  requester: string
  want: number
  /** Chunks the requester is already fetching. */
  inflight: Set<number>
  /** chunk → sources that served it corrupt or failed, to avoid this time. */
  exclude: Map<number, Set<string>>
}

export interface Assignment {
  chunk: number
  source: string
}

export type Rng = () => number

export interface Strategy {
  name: StrategyName
  assign(snapshot: SwarmSnapshot, req: AssignRequest, policy: DistributionPolicy, rng: Rng): Assignment[]
}

/** Deterministic PRNG (mulberry32) so tests and tie-breaks are reproducible. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Whether the origin may serve this chunk to this requester.
 * - broad: only chunks no live peer holds, and only one origin copy in flight
 *   per chunk ("super-seeding"), so the origin emits about one copy in total.
 * - few-fast: only the seed hosts; everyone else waits for peers, unless every
 *   seed is gone.
 */
export function originAllowed(s: SwarmSnapshot, req: AssignRequest, p: DistributionPolicy, chunk: number, availability: number): boolean {
  if (p.strategy === 'origin-only') return true
  if (req.exclude.get(chunk)?.has(ORIGIN) && availability > 0) return false
  if (p.seeding === 'few-fast') {
    const liveSeeds = p.seeds.filter((id) => s.peers.some((peer) => peer.id === id && peer.live))
    if (liveSeeds.includes(req.requester)) return true
    if (liveSeeds.length > 0) return false
  }
  return availability === 0 && (s.originInFlight.get(chunk) ?? 0) === 0
}
