/**
 * In-memory counters behind the dashboard. Hit statuses are HIT, COALESCED
 * (joined another request's fill), REVALIDATED (origin said 304) and STALE
 * (served under stale-if-error); MISS started an origin download. Request
 * and byte hit ratios count only served responses, never denials or errors.
 * @module node/stats
 */
import { HIT_STATUSES, type AccessRecord, type CacheStatus } from './access-log.js'
import type { FillSummary } from './fill.js'

export class NodeStats {
  since = Date.now()
  epoch = 1
  requests: Record<CacheStatus, number> = { HIT: 0, MISS: 0, COALESCED: 0, REVALIDATED: 0, STALE: 0, DENIED: 0, ERROR: 0 }
  bytes: Record<CacheStatus, number> = { HIT: 0, MISS: 0, COALESCED: 0, REVALIDATED: 0, STALE: 0, DENIED: 0, ERROR: 0 }
  originBodyFetches = 0
  originBytes = 0
  originRevalidations = 0
  originErrors = 0
  fillsCommitted = 0
  fillsFailed: Record<string, number> = {}
  coalescedWaiters = 0
  staleRefused = 0
  revokedStreams = 0
  abortedResponses = 0
  recentFills: FillSummary[] = []

  record(rec: AccessRecord): void {
    this.requests[rec.cache]++
    this.bytes[rec.cache] += rec.bytes
    if (rec.aborted) this.abortedResponses++
  }

  fillFinished(summary: FillSummary): void {
    if (summary.state === 'committed') this.fillsCommitted++
    else this.fillsFailed[summary.failReason ?? 'unknown'] = (this.fillsFailed[summary.failReason ?? 'unknown'] ?? 0) + 1
    this.recentFills.unshift(summary)
    if (this.recentFills.length > 25) this.recentFills.length = 25
  }

  ratios() {
    let hitReq = 0
    let hitBytes = 0
    for (const s of HIT_STATUSES) {
      hitReq += this.requests[s]
      hitBytes += this.bytes[s]
    }
    const servedReq = hitReq + this.requests.MISS
    const servedBytes = hitBytes + this.bytes.MISS
    return {
      servedRequests: servedReq,
      servedBytes,
      hitRequests: hitReq,
      hitBytes,
      requestHitRatio: servedReq > 0 ? hitReq / servedReq : 0,
      byteHitRatio: servedBytes > 0 ? hitBytes / servedBytes : 0,
    }
  }

  reset(): void {
    const fresh = new NodeStats()
    Object.assign(this, fresh, { epoch: this.epoch + 1, since: Date.now() })
  }
}
