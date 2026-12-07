/**
 * The routing layer: consistent hashing over the live cache nodes.
 *
 * Membership comes from Valkey heartbeats, refreshed every second. A node that
 * refuses a connection is skipped locally for NODE_SUSPECT_MS, before its
 * heartbeat expires. The request then goes to the next node in the key's
 * preference list, the same node every router picks, so concurrent requests
 * for a key whose owner died still meet on one node and share one fill.
 * @module api/services/router
 */
import http from 'node:http'
import type { Request, Response } from 'express'
import type { Redis } from 'ioredis'
import { config } from '../../shared/config.js'
import { signIdentity, type Identity } from '../../shared/identity.js'
import { describeError, logger } from '../../shared/logger.js'
import { readMembers, type MemberRecord } from '../../shared/membership.js'
import { HashRing, type RingMember } from '../../ring/ring.js'

export interface RingEvent {
  ts: number
  type: 'joined' | 'left' | 'suspected'
  node: string
}

export interface KnownNode {
  id: string
  url: string
  alive: boolean
  suspectUntil: number
  lastSeen: number
  startedAt: number
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 })

export class RingRouter {
  ring = new HashRing([], config.router.vnodes)
  readonly known = new Map<string, KnownNode>()
  readonly events: RingEvent[] = []
  readonly inFlight = new Map<string, number>()
  private timer: NodeJS.Timeout | null = null
  routed = 0
  failovers = 0

  constructor(private redis: Redis | null, private opts = config.router) {}

  start(): void {
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), this.opts.membershipRefreshMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
  }

  /** For tests: set the membership directly. */
  setMembers(members: RingMember[]): void {
    this.apply(members.map((m) => ({ ...m, startedAt: 0, heartbeatAt: Date.now() })))
  }

  async refresh(): Promise<void> {
    if (!this.redis) return
    try {
      this.apply(await readMembers(this.redis))
    } catch (err) {
      logger.warn({ err: describeError(err) }, 'membership refresh failed; keeping the last ring')
    }
  }

  private apply(members: MemberRecord[]): void {
    const now = Date.now()
    const ids = new Set(members.map((m) => m.id))
    for (const m of members) {
      const k = this.known.get(m.id)
      if (!k || !k.alive) this.event('joined', m.id)
      this.known.set(m.id, { id: m.id, url: m.url, alive: true, suspectUntil: k?.suspectUntil ?? 0, lastSeen: now, startedAt: m.startedAt })
    }
    for (const k of this.known.values()) {
      if (!ids.has(k.id) && k.alive) {
        k.alive = false
        this.event('left', k.id)
      }
    }
    // Rebuild when the set of (id, url) changes: a node that restarts elsewhere under the same id must not keep its old address.
    const current = [...this.ring.members.values()].map((m) => `${m.id}=${m.url}`).sort().join(',')
    const next = members.map((m) => `${m.id}=${m.url}`).sort().join(',')
    if (current !== next) this.ring = new HashRing(members.map((m) => ({ id: m.id, url: m.url })), this.opts.vnodes)
  }

  private event(type: RingEvent['type'], node: string): void {
    this.events.unshift({ ts: Date.now(), type, node })
    if (this.events.length > 30) this.events.length = 30
  }

  suspect(id: string): void {
    const k = this.known.get(id)
    if (!k) return
    if (k.suspectUntil < Date.now()) this.event('suspected', id)
    k.suspectUntil = Date.now() + this.opts.suspectMs
  }

  /** Owner first, suspects moved to the end (still tried if nothing else answers). */
  route(key: string): RingMember[] {
    let prefs = this.ring.preferenceList(key)
    if (this.opts.boundedLoadEpsilon > 0) {
      const first = this.ring.boundedOwner(key, this.inFlight, this.opts.boundedLoadEpsilon)
      if (first) prefs = [first, ...prefs.filter((m) => m.id !== first.id)]
    }
    const now = Date.now()
    const healthy = prefs.filter((m) => (this.known.get(m.id)?.suspectUntil ?? 0) <= now)
    const suspects = prefs.filter((m) => (this.known.get(m.id)?.suspectUntil ?? 0) > now)
    return [...healthy, ...suspects]
  }

  async proxy(req: Request, res: Response, who: Identity, ns: string, path: string): Promise<void> {
    const key = `${ns}/${path}`
    const prefs = this.route(key)
    if (prefs.length === 0) {
      res.status(503).json({ error: { code: 'NO_NODES', message: 'no cache nodes are in the ring' } })
      return
    }
    const owner = this.ring.owner(key)
    const token = signIdentity(who, config.identitySecret, config.identityTtlSeconds)
    this.routed++
    for (let i = 0; i < prefs.length; i++) {
      const node = prefs[i]
      const label = node.id === owner?.id ? 'owner' : `failover from ${owner?.id ?? '?'}`
      if (i > 0) this.failovers++
      const outcome = await this.forward(node, req, res, token, `/files/${encodeURIComponent(ns)}/${path.split('/').map(encodeURIComponent).join('/')}`, label)
      if (outcome === 'done') return
      this.suspect(node.id)
      if (res.destroyed) return
    }
    res.status(503).json({ error: { code: 'ALL_NODES_DOWN', message: 'no cache node answered' } })
  }

  private forward(node: RingMember, req: Request, res: Response, token: string, path: string, label: string): Promise<'done' | 'unreachable'> {
    return new Promise((resolve) => {
      const headers: Record<string, string> = { 'x-fc-identity': token }
      for (const h of ['range', 'if-match', 'if-none-match']) {
        const v = req.headers[h]
        if (typeof v === 'string') headers[h] = v
      }
      this.inFlight.set(node.id, (this.inFlight.get(node.id) ?? 0) + 1)
      let responded = false
      let settled = false
      const done = (outcome: 'done' | 'unreachable') => {
        if (settled) return
        settled = true
        this.inFlight.set(node.id, Math.max(0, (this.inFlight.get(node.id) ?? 1) - 1))
        resolve(outcome)
      }
      const upstream = http.request(new URL(path, node.url), { method: 'GET', headers, agent })
      // The client going away cancels only this reader upstream; the node's fill carries on for the others.
      const onClientClose = () => {
        if (!res.writableFinished) upstream.destroy()
        done('done')
      }
      res.once('close', onClientClose)
      upstream.on('socket', (socket) => {
        if (!socket.connecting) return
        const t = setTimeout(() => upstream.destroy(Object.assign(new Error('connect timeout'), { code: 'ECONNTIMEOUT' })), 1000)
        socket.once('connect', () => clearTimeout(t))
        socket.once('close', () => clearTimeout(t))
      })
      upstream.on('response', (ures) => {
        responded = true
        res.status(ures.statusCode ?? 502)
        for (const [k, v] of Object.entries(ures.headers)) {
          if (v === undefined || k === 'connection' || k === 'keep-alive' || k === 'transfer-encoding') continue
          res.setHeader(k, v)
        }
        res.setHeader('X-Cache-Route', `${node.id} (${label})`)
        ures.pipe(res)
        ures.on('aborted', () => res.destroy())
        ures.on('error', () => res.destroy())
      })
      upstream.on('error', (err) => {
        if (!responded) {
          logger.debug({ node: node.id, err: describeError(err) }, 'node unreachable; failing over')
          res.off('close', onClientClose)
          done('unreachable')
        } else res.destroy()
      })
      upstream.end()
    })
  }

  snapshot() {
    const now = Date.now()
    return {
      nodes: [...this.known.values()].map((k) => ({ ...k, suspect: k.suspectUntil > now, inRing: this.ring.members.has(k.id), inFlight: this.inFlight.get(k.id) ?? 0 })),
      shares: this.ring.shares(),
      events: this.events,
      routed: this.routed,
      failovers: this.failovers,
      vnodes: this.opts.vnodes,
      boundedLoadEpsilon: this.opts.boundedLoadEpsilon,
    }
  }
}
