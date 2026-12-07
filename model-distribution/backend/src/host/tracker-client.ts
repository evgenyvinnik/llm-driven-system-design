/**
 * The host's side of the tracker protocol.
 *
 * - Heartbeat (every second): the full bitmap of every version, activation
 *   pointers, rates, serving load and per-distribution counters. Because it is
 *   complete, a tracker that restarts with an empty memory has its view back
 *   one heartbeat later. The reply carries the desired distributions, purges,
 *   and chunks to re-verify after a peer complained.
 * - Have-messages (batched every 150 ms): one per verified or lost chunk, with
 *   the transfer record. A tracker that doesn't know the host answers 409
 *   RESYNC; the host heartbeats first and resends.
 * - Reports and events: corrupt or failed sources, rejected manifests, resumes.
 * Everything queues while the tracker is down and drains when it returns.
 * @module host/tracker-client
 */
import { config } from '../shared/config.js'
import { FleetCallError, fleetJson } from '../shared/http.js'
import { logger } from '../shared/logger.js'
import type { DesiredDistribution, HostRuntime } from './runtime.js'

interface HeartbeatResponse {
  distributions: DesiredDistribution[]
  purge: string[]
  reverify: { version: string; chunk: number }[]
  scrub?: string[]
}

export class TrackerLink {
  private hbTimer: NodeJS.Timeout | null = null
  private flushing = false
  private beating = false
  trackerReachable = false

  constructor(private readonly host: HostRuntime) {}

  start(): void {
    this.host.onHeartbeatRequest(() => void this.heartbeat())
    const loop = async () => {
      await this.heartbeat()
      this.hbTimer = setTimeout(loop, config.host.heartbeatMs)
    }
    void loop()
    setInterval(() => void this.flush(), 150)
  }

  stop(): void {
    if (this.hbTimer) clearTimeout(this.hbTimer)
  }

  heartbeatBody() {
    const h = this.host
    const s = h.state
    const versions = Object.values(s.versions)
      .filter((v) => v.state !== 'evicted')
      .map((v) => {
        const bitmap = h.bitmaps.get(v.version)
        return { version: v.version, state: v.state, distributionId: v.distributionId, chunkCount: v.chunkCount, have: bitmap?.toBase64() ?? '', haveCount: bitmap?.count() ?? 0 }
      })
    const counters = Object.values(s.counters)
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 12)
    return {
      hostId: h.id,
      rack: h.rack,
      url: h.url,
      seq: h.nextSeq(),
      startedAt: h.startedAt,
      current: s.current,
      previous: s.previous,
      capMiBps: h.capMiBps,
      slowed: h.slowed,
      corruptTransitPending: h.corruptTransit,
      versions,
      rates: {
        downBps: h.meters.down.rate(),
        upBps: h.meters.up.rate(),
        originBps: h.meters.origin.rate(),
        sameRackBps: h.meters.sameRack.rate(),
        crossRackBps: h.meters.crossRack.rate(),
        crossUpBps: h.meters.crossUp.rate(),
      },
      health: h.health(),
      serving: h.serving.recent(30),
      counters,
    }
  }

  async heartbeat(): Promise<void> {
    if (this.beating) return
    this.beating = true
    try {
      const res = await fleetJson<HeartbeatResponse>(`${config.trackerUrl}/v1/heartbeat`, { body: this.heartbeatBody(), timeoutMs: 2500 })
      if (!this.trackerReachable) logger.info('tracker reachable')
      this.trackerReachable = true
      for (const v of res.purge) this.host.purge(v)
      for (const r of res.reverify) await this.host.reverify(r.version, r.chunk)
      for (const v of res.scrub ?? []) await this.host.scrub(v)
      await this.host.reconcile(res.distributions)
    } catch (err) {
      if (this.trackerReachable) logger.warn({ err: (err as Error).message }, 'tracker unreachable; keeping in-flight work, queueing reports')
      this.trackerReachable = false
    } finally {
      this.beating = false
    }
  }

  async flush(): Promise<void> {
    if (this.flushing || !this.trackerReachable) return
    this.flushing = true
    const send = async <T>(path: string, items: T[], requeue: (items: T[]) => void, key: string) => {
      if (items.length === 0) return
      try {
        await fleetJson(`${config.trackerUrl}${path}`, { body: { hostId: this.host.id, [key]: items }, timeoutMs: 2500 })
      } catch (err) {
        requeue(items)
        if (err instanceof FleetCallError && err.code === 'RESYNC') void this.heartbeat()
      }
    }
    try {
      await send('/v1/have', this.host.takeHaves(), (x) => this.host.requeueHaves(x), 'messages')
      await send('/v1/report', this.host.takeReports(), (x) => this.host.requeueReports(x), 'reports')
      await send('/v1/events', this.host.takeEvents(), (x) => this.host.requeueEvents(x), 'events')
    } finally {
      this.flushing = false
    }
  }
}
