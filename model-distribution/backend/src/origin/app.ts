/**
 * The origin (release service): builds and signs releases, and serves chunks
 * through ONE throttled uplink, the resource whose single-copy time is the
 * lower bound. It counts egress per distribution, which is how experiments
 * measure "one copy plus overhead" against "N copies".
 *
 * Outage modes for the chaos panel: `down` refuses every chunk, `partial`
 * fails a fraction of requests with 503.
 * @module origin/app
 */
import express from 'express'
import { z } from 'zod'
import { sleepUntil, type TokenBucket } from '../domain/token-bucket.js'
import { requireFleetToken } from '../shared/auth.js'
import { getLinkRateBps, keys, reserveLink } from '../shared/cache.js'
import { config, MiB } from '../shared/config.js'
import { asyncHandler, errorHandler, HttpError } from '../shared/errors.js'
import { httpMetrics, metricsHandler, originEgress } from '../shared/metrics.js'
import type { ReleaseStore } from './release-store.js'

export interface OriginState {
  rateMiBps: number
  outage: 'ok' | 'down' | 'partial'
  errorRate: number
  totalBytes: number
  requests: number
  failures: number
  byDistribution: Record<string, number>
}

const buildSchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  fileSize: z.number().int().min(64 * 1024).max(1024 * MiB),
  chunkSize: z.number().int().min(64 * 1024).max(16 * MiB),
  metadata: z.object({
    kind: z.enum(['release', 'experiment']),
    notes: z.string().max(500).optional(),
    healthFault: z.object({ errorRate: z.number().min(0).max(1) }).nullable().optional(),
  }),
})

export function createOriginApp(store: ReleaseStore, bucket: TokenBucket, state: OriginState, onChange: () => void) {
  const app = express()
  app.disable('x-powered-by')
  app.use(httpMetrics)
  app.use(express.json({ limit: '256kb' }))
  app.get('/health', (_req, res) => res.json({ status: 'ok', outage: state.outage }))
  app.get('/metrics', metricsHandler)
  app.use('/v1', requireFleetToken)

  let linkRate = { bps: config.net.rackLinkMiBps * MiB, at: 0 }

  app.post('/v1/releases', (req, res) => {
    const body = buildSchema.parse(req.body)
    try {
      const { envelope, created } = store.build(body)
      store.retain(config.release.originKeep, [body.version])
      res.status(created ? 201 : 200).json(envelope)
    } catch (err) {
      if ((err as { code?: string }).code === 'VERSION_EXISTS') throw new HttpError(409, 'VERSION_EXISTS', (err as Error).message)
      throw err
    }
  })

  app.get('/v1/manifests/:version', (req, res) => {
    const env = store.get(req.params.version)
    if (!env) throw new HttpError(404, 'NOT_FOUND', 'unknown version')
    res.json(env)
  })

  app.get(
    '/v1/chunks/:version/:index',
    asyncHandler(async (req, res) => {
      state.requests++
      if (state.outage === 'down' || (state.outage === 'partial' && Math.random() < state.errorRate)) {
        state.failures++
        throw new HttpError(503, 'ORIGIN_UNAVAILABLE', `origin outage (${state.outage})`)
      }
      const index = Number.parseInt(req.params.index, 10)
      const env = store.get(req.params.version)
      const entry = env?.manifest.chunks[index]
      if (!env || !entry) throw new HttpError(404, 'NOT_FOUND', 'unknown chunk')
      const readyAt = [bucket.reserve(entry.size)]
      const rack = req.get('x-requester-rack')
      if (rack) {
        if (Date.now() - linkRate.at > 2000) linkRate = { bps: await getLinkRateBps(config.net.rackLinkMiBps), at: Date.now() }
        // Origin traffic crosses the core into the rack, so it uses that rack's downlink.
        readyAt.push(Date.now() + (await reserveLink(keys.link(rack, 'down'), entry.size, linkRate.bps)))
      }
      const data = await store.readChunk(req.params.version, index)
      await sleepUntil(Math.max(...readyAt))
      state.totalBytes += entry.size
      const dist = req.get('x-distribution-id')
      if (dist) state.byDistribution[dist] = (state.byDistribution[dist] ?? 0) + entry.size
      originEgress.inc(entry.size)
      res.type('application/octet-stream').send(data)
    }),
  )

  app.get('/v1/stats', (req, res) => {
    const id = typeof req.query.distributionId === 'string' ? req.query.distributionId : null
    res.json({
      rateMiBps: state.rateMiBps,
      outage: state.outage,
      errorRate: state.errorRate,
      totalBytes: state.totalBytes,
      requests: state.requests,
      failures: state.failures,
      ...(id ? { distributionBytes: state.byDistribution[id] ?? 0 } : { byDistribution: state.byDistribution }),
    })
  })

  app.post('/v1/admin/outage', (req, res) => {
    const { mode, errorRate } = z.object({ mode: z.enum(['ok', 'down', 'partial']), errorRate: z.number().min(0).max(1).optional() }).parse(req.body)
    state.outage = mode
    state.errorRate = errorRate ?? (mode === 'partial' ? 0.5 : 0)
    onChange()
    res.json({ outage: state.outage, errorRate: state.errorRate })
  })

  app.post('/v1/admin/rate', (req, res) => {
    const { mibps } = z.object({ mibps: z.number().min(0.1).max(256) }).parse(req.body)
    state.rateMiBps = mibps
    bucket.setRate(mibps * MiB)
    onChange()
    res.json({ rateMiBps: mibps })
  })

  app.use(errorHandler)
  return app
}
