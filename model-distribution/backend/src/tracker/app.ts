/**
 * The tracker's HTTP protocol (fleet token on everything under /v1):
 *
 *   POST /v1/heartbeat   full host state in; desired distributions, reverify list out
 *   POST /v1/have        batched have-messages; 409 RESYNC if the host is unknown
 *   POST /v1/assign      next chunks and sources for one host, by the distribution's strategy
 *   POST /v1/report      corrupt or failed transfers; strikes and bans
 *   POST /v1/events      host-side events (rejected manifest, resume, chaos)
 *   GET  /v1/manifest/:distributionId   the signed envelope (the host verifies it, not us)
 *   GET  /v1/state       the whole view, for the e2e checks
 * @module tracker/app
 */
import express from 'express'
import { z } from 'zod'
import { requireFleetToken } from '../shared/auth.js'
import { asyncHandler, errorHandler, HttpError } from '../shared/errors.js'
import { recordEvent } from '../shared/events.js'
import { logger } from '../shared/logger.js'
import { httpMetrics, metricsHandler, peerStrikes } from '../shared/metrics.js'
import { bufferTransfer, persistHost, persistStrike } from './persist.js'
import { UnknownHostError, type HeartbeatBody, type Swarm } from './swarm.js'

const transferSchema = z.object({
  id: z.string().max(64),
  source: z.string().max(32),
  sourceRack: z.string().max(32),
  bytes: z.number().int().nonnegative(),
  startedAt: z.number(),
  finishedAt: z.number(),
  outcome: z.enum(['ok', 'corrupt', 'error']),
  reason: z.string().max(200).optional(),
})

const haveSchema = z.object({
  hostId: z.string().max(16),
  messages: z
    .array(
      z.object({
        hostId: z.string().optional(),
        seq: z.number().int(),
        distributionId: z.string().max(64),
        version: z.string().max(64),
        chunk: z.number().int().nonnegative(),
        lost: z.boolean().optional(),
        transfer: transferSchema.optional(),
      }),
    )
    .max(1000),
})

const assignSchema = z.object({
  hostId: z.string().max(16),
  distributionId: z.string().max(64),
  want: z.number().int().min(0).max(32),
  inflight: z.array(z.number().int()).max(64),
  exclude: z.array(z.object({ chunk: z.number().int(), sources: z.array(z.string()) })).max(4096),
})

const reportSchema = z.object({
  hostId: z.string().max(16),
  reports: z
    .array(
      z.object({
        distributionId: z.string().max(64),
        chunk: z.number().int().nonnegative(),
        source: z.string().max(32),
        reason: z.string().max(64),
        transfer: transferSchema,
      }),
    )
    .max(1000),
})

const eventsSchema = z.object({
  hostId: z.string().max(16),
  events: z.array(z.object({ kind: z.string().max(64), detail: z.record(z.unknown()) })).max(500),
})

export function createTrackerApp(swarm: Swarm) {
  const app = express()
  app.disable('x-powered-by')
  app.use(httpMetrics)
  app.use(express.json({ limit: '4mb' }))
  app.get('/health', (_req, res) => res.json({ status: 'ok', startedAt: swarm.startedAt, hosts: swarm.hosts.size }))
  app.get('/metrics', metricsHandler)
  app.use('/v1', requireFleetToken)

  app.post(
    '/v1/heartbeat',
    asyncHandler(async (req, res) => {
      const body = req.body as HeartbeatBody
      if (!body?.hostId || !Array.isArray(body.versions)) throw new HttpError(422, 'VALIDATION_FAILED', 'bad heartbeat')
      const { isNew, returned, entry } = swarm.heartbeat(body)
      if (returned) void recordEvent('host_returned', 'tracker', { hostId: entry.id }, { current: entry.current })
      void persistHost(entry, true, isNew || returned).catch((err) => logger.warn({ err: err.message }, 'host persist failed'))
      res.json({ distributions: swarm.desiredFor(), purge: [], reverify: swarm.takeReverify(entry.id), scrub: swarm.takeScrubs(entry.id) })
    }),
  )

  app.post('/v1/have', (req, res) => {
    const { hostId, messages } = haveSchema.parse(req.body)
    try {
      swarm.have(hostId, messages)
    } catch (err) {
      if (err instanceof UnknownHostError) throw new HttpError(409, 'RESYNC', 'unknown host; send a heartbeat first')
      throw err
    }
    const rack = swarm.hosts.get(hostId)?.rack ?? 'r?'
    for (const m of messages) {
      if (m.transfer) bufferTransfer({ ...m.transfer, distributionId: m.distributionId, hostId, chunk: m.chunk, destRack: rack })
    }
    res.json({ applied: messages.length })
  })

  app.post('/v1/assign', (req, res) => {
    const b = assignSchema.parse(req.body)
    try {
      const assignments = swarm.assign(b.hostId, b.distributionId, b.want, b.inflight, b.exclude)
      res.json({ assignments, retryAfterMs: assignments.length === 0 ? 250 : 0 })
    } catch (err) {
      if (err instanceof UnknownHostError) throw new HttpError(409, 'RESYNC', 'unknown host; send a heartbeat first')
      throw err
    }
  })

  app.post(
    '/v1/report',
    asyncHandler(async (req, res) => {
      const { hostId, reports } = reportSchema.parse(req.body)
      const rack = swarm.hosts.get(hostId)?.rack ?? 'r?'
      const results = []
      for (const r of reports) {
        swarm.clearAssignment(r.distributionId, hostId, r.chunk)
        bufferTransfer({ ...r.transfer, distributionId: r.distributionId, hostId, chunk: r.chunk, destRack: rack })
        const d = swarm.dists.get(r.distributionId)
        if (!d || (r.reason !== 'hash_mismatch' && r.reason !== 'size_mismatch')) continue
        const score = d.scores.record({ source: r.source, reporter: hostId, chunk: r.chunk })
        peerStrikes.inc({ banned: String(score.banned) })
        results.push(score)
        if (r.source === 'origin') {
          void recordEvent('corrupt_from_origin', 'tracker', { distributionId: d.id, hostId }, { chunk: r.chunk })
          continue
        }
        await persistStrike(d.id, r.source, hostId, r.chunk, r.reason)
        swarm.queueReverify(r.source, d.version, r.chunk)
        void recordEvent('peer_penalized', 'tracker', { distributionId: d.id, hostId: r.source }, { reporter: hostId, chunk: r.chunk, reason: r.reason, strikes: score.strikes, banned: score.banned })
        if (score.newlyBanned) swarm.queueScrub(r.source, d.version)
        if (score.newlyBanned) void recordEvent('peer_banned', 'tracker', { distributionId: d.id, hostId: r.source }, { strikes: score.strikes, reporters: score.reporters })
      }
      res.json({ results })
    }),
  )

  app.post(
    '/v1/events',
    asyncHandler(async (req, res) => {
      const { hostId, events } = eventsSchema.parse(req.body)
      for (const e of events) {
        const distributionId = typeof e.detail.distributionId === 'string' ? e.detail.distributionId : null
        await recordEvent(e.kind, hostId, { hostId, distributionId }, e.detail)
      }
      res.json({ recorded: events.length })
    }),
  )

  app.get('/v1/manifest/:distributionId', (req, res) => {
    const d = swarm.dists.get(req.params.distributionId)
    if (!d) throw new HttpError(404, 'NOT_FOUND', 'unknown distribution')
    res.json(d.envelope)
  })

  app.get('/v1/state', (_req, res) => {
    res.json({
      startedAt: swarm.startedAt,
      inflightAssignments: swarm.inflightCount(),
      distributions: [...swarm.dists.values()].map((d) => ({ id: d.id, version: d.version, status: d.status, strategy: d.strategy, scores: d.scores.list() })),
      hosts: [...swarm.hosts.values()].map((h) => ({
        id: h.id,
        rack: h.rack,
        live: swarm.isLive(h),
        current: h.current,
        versions: Object.fromEntries([...h.versions.entries()].map(([v, x]) => [v, { state: x.state, haveCount: x.have.count(), have: x.have.toBase64() }])),
      })),
    })
  })

  app.use(errorHandler)
  return app
}
