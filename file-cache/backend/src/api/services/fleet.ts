/**
 * Fan-out reads across the cache fleet and the origin for the dashboard,
 * objects browser and reads log. Each node call has a short timeout; a dead
 * node shows up as unreachable instead of stalling the page.
 * @module api/services/fleet
 */
import { config } from '../../shared/config.js'
import { fetchJson } from '../../shared/http-json.js'
import { internalHeaders } from '../../shared/internal-auth.js'
import { describeError } from '../../shared/logger.js'
import type { RingRouter } from './router.js'

/* eslint-disable @typescript-eslint/no-explicit-any */
export type NodeStatsDto = any
export type EntryDto = any
export type AccessDto = any

const H = internalHeaders()

export async function nodeStats(router: RingRouter) {
  const nodes = [...router.known.values()]
  return Promise.all(
    nodes.map(async (n) => {
      try {
        return { id: n.id, url: n.url, alive: n.alive, reachable: true, stats: await fetchJson<NodeStatsDto>(`${n.url}/internal/stats`, { headers: H, timeoutMs: 1500 }), error: null }
      } catch (err) {
        return { id: n.id, url: n.url, alive: n.alive, reachable: false, stats: null, error: describeError(err) }
      }
    }),
  )
}

export async function originStats(limit = 25) {
  try {
    const [stats, chaos] = await Promise.all([
      fetchJson<any>(`${config.origin.url}/stats?limit=${limit}`, { headers: H, timeoutMs: 1500 }),
      fetchJson<any>(`${config.origin.url}/chaos`, { headers: H, timeoutMs: 1500 }),
    ])
    return { reachable: true, stats, chaos, error: null }
  } catch (err) {
    return { reachable: false, stats: null, chaos: null, error: describeError(err) }
  }
}

const STATUSES = ['HIT', 'MISS', 'COALESCED', 'REVALIDATED', 'STALE', 'DENIED', 'ERROR'] as const
const HITS = ['HIT', 'COALESCED', 'REVALIDATED', 'STALE'] as const

export function aggregate(rows: Awaited<ReturnType<typeof nodeStats>>) {
  const requests: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]))
  const bytes: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]))
  const evictions: Record<string, number> = { capacity: 0, admission: 0, superseded: 0, manual: 0 }
  const fillsFailed: Record<string, number> = {}
  let usedBytes = 0
  let budgetBytes = 0
  let pendingFreeBytes = 0
  let transientBytes = 0
  let originBytes = 0
  let originFetches = 0
  let revalidations = 0
  let coalescedWaiters = 0
  let fillsCommitted = 0
  let admissionRejected = 0
  let staleRefused = 0
  let revokedStreams = 0
  const inFlight: any[] = []
  const recentFills: any[] = []
  for (const r of rows) {
    const s = r.stats
    if (!s) continue
    for (const k of STATUSES) {
      requests[k] += s.requests[k] ?? 0
      bytes[k] += s.bytes[k] ?? 0
    }
    for (const [k, v] of Object.entries(s.evictions as Record<string, number>)) evictions[k] = (evictions[k] ?? 0) + v
    for (const [k, v] of Object.entries(s.fills.failed as Record<string, number>)) fillsFailed[k] = (fillsFailed[k] ?? 0) + v
    usedBytes += s.disk.usedBytes
    budgetBytes += s.node.budgetBytes
    pendingFreeBytes += s.disk.pendingFreeBytes
    transientBytes += s.disk.transientBytes
    originBytes += s.origin.bytes
    originFetches += s.origin.bodyFetches
    revalidations += s.origin.revalidations
    coalescedWaiters += s.fills.coalescedWaiters
    fillsCommitted += s.fills.committed
    admissionRejected += s.admission.rejected
    staleRefused += s.stale.refused
    revokedStreams += s.revokedStreams
    for (const f of s.fills.inFlight) inFlight.push({ ...f, node: r.id })
    for (const f of s.fills.recent) recentFills.push({ ...f, node: r.id })
  }
  const hitReq = HITS.reduce((a, k) => a + requests[k], 0)
  const hitBytes = HITS.reduce((a, k) => a + bytes[k], 0)
  const servedReq = hitReq + requests.MISS
  const servedBytes = hitBytes + bytes.MISS
  recentFills.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
  return {
    requests,
    bytes,
    servedRequests: servedReq,
    servedBytes,
    requestHitRatio: servedReq ? hitReq / servedReq : 0,
    byteHitRatio: servedBytes ? hitBytes / servedBytes : 0,
    originBytes,
    originFetches,
    originBytesSaved: Math.max(0, servedBytes - originBytes),
    revalidations,
    coalescedWaiters,
    fillsCommitted,
    fillsFailed,
    inFlight,
    recentFills: recentFills.slice(0, 20),
    evictions,
    admissionRejected,
    staleRefused,
    revokedStreams,
    disk: { usedBytes, budgetBytes, pendingFreeBytes, transientBytes },
  }
}

export async function fleetEntries(router: RingRouter, ns?: string): Promise<EntryDto[]> {
  const out: EntryDto[] = []
  await Promise.all(
    [...router.known.values()]
      .filter((n) => n.alive)
      .map(async (n) => {
        try {
          const q = ns ? `?ns=${encodeURIComponent(ns)}` : ''
          const r = await fetchJson<{ entries: EntryDto[] }>(`${n.url}/internal/entries${q}`, { headers: H, timeoutMs: 2000 })
          out.push(...r.entries)
        } catch {
          /* node down: its entries are not listed */
        }
      }),
  )
  return out.sort((a, b) => b.lastAccess - a.lastAccess)
}

export async function fleetAccessLog(router: RingRouter, limit: number): Promise<AccessDto[]> {
  const out: AccessDto[] = []
  await Promise.all(
    [...router.known.values()]
      .filter((n) => n.alive)
      .map(async (n) => {
        try {
          const r = await fetchJson<{ records: AccessDto[] }>(`${n.url}/internal/access-log?limit=${limit}`, { headers: H, timeoutMs: 2000 })
          out.push(...r.records)
        } catch {
          /* skip */
        }
      }),
  )
  return out.sort((a, b) => b.ts - a.ts).slice(0, limit)
}

export function nodeUrl(router: RingRouter, id: string): string | null {
  return router.known.get(id)?.url ?? null
}
