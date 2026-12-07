/**
 * HTTP surface of a cache node.
 *
 *   GET  /files/:ns/<path>              the data path (signed identity required)
 *   GET  /health, /metrics
 *   GET  /internal/stats                dashboard numbers for this node
 *   GET  /internal/entries              the index (objects browser)
 *   GET  /internal/access-log           recent lines, or one epoch from the file
 *   POST /internal/stats/reset          new epoch for counters and the log
 *   POST /internal/entries/:id/pin      { pinned }
 *   POST /internal/entries/:id/evict    manual eviction (refcount-safe)
 * @module node/app
 */
import express from 'express'
import { z } from 'zod'
import { config } from '../shared/config.js'
import { errorHandler, HttpError, wrap } from '../shared/errors.js'
import { verifyIdentity } from '../shared/identity.js'
import { requireInternal } from '../shared/internal-auth.js'
import type { CacheNode } from './cache-node.js'
import type { NodeMetrics } from './metrics.js'

export function createNodeApp(node: CacheNode, opts: { identitySecret?: string; metrics?: NodeMetrics } = {}) {
  const secret = opts.identitySecret ?? config.identitySecret
  const app = express()
  app.disable('x-powered-by')

  app.get('/health', (_req, res) => res.status(node.ready ? 200 : 503).json({ status: node.ready ? 'ok' : 'starting', node: node.opts.id }))
  app.get(
    '/metrics',
    wrap(async (_req, res) => {
      if (!opts.metrics) throw new HttpError(404, 'NO_METRICS', 'metrics disabled')
      res.setHeader('Content-Type', opts.metrics.contentType)
      res.send(await opts.metrics.render())
    }),
  )

  app.get(
    '/files/:ns/*',
    wrap(async (req, res) => {
      const who = verifyIdentity(req.header('x-fc-identity'), secret)
      if (!who) throw new HttpError(401, 'UNAUTHENTICATED', 'missing or invalid identity')
      await node.serve(req, res, who, req.params.ns, (req.params as Record<string, string>)[0] ?? '')
    }),
  )

  const internal = express.Router()
  internal.use(requireInternal)
  internal.get('/stats', (_req, res) => res.json(node.statsDto()))
  internal.get('/entries', (req, res) => {
    const q = z.object({ ns: z.string().optional(), state: z.string().optional(), limit: z.coerce.number().int().min(1).max(5000).optional() }).parse(req.query)
    res.json({ node: node.opts.id, entries: node.entryDtos(q) })
  })
  internal.get('/access-log', (req, res) => {
    const q = z.object({ epoch: z.coerce.number().int().optional(), limit: z.coerce.number().int().min(1).max(500).optional() }).parse(req.query)
    if (q.epoch !== undefined) res.json({ node: node.opts.id, epoch: q.epoch, records: node.accessLog.readEpoch(q.epoch) })
    else res.json({ node: node.opts.id, epoch: node.stats.epoch, records: node.accessLog.latest(q.limit ?? 100) })
  })
  internal.post('/stats/reset', (_req, res) => res.json({ epoch: node.resetStats() }))
  internal.post('/entries/:id/pin', express.json(), (req, res) => {
    const { pinned } = z.object({ pinned: z.boolean() }).parse(req.body)
    if (!node.entry(req.params.id)) throw new HttpError(404, 'NOT_FOUND', 'no such entry')
    res.json({ ok: node.pin(req.params.id, pinned) })
  })
  internal.post('/entries/:id/evict', (req, res) => {
    if (!node.entry(req.params.id)) throw new HttpError(404, 'NOT_FOUND', 'no such entry')
    res.json({ ok: node.evict(req.params.id), entry: node.entryDtos().find((e) => e.id === req.params.id) ?? null })
  })
  app.use('/internal', internal)

  app.use(errorHandler)
  return app
}
