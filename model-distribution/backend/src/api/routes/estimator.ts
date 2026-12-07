/**
 * The estimator: bandwidth lower bounds for any parameters, plus every finished
 * local run with its measured time and its own bound, for the chart.
 */
import { Router } from 'express'
import { z } from 'zod'
import { computeBounds, PRODUCTION_EXAMPLE } from '../../domain/bounds.js'
import { requireAuth } from '../../shared/auth.js'
import { pool } from '../../shared/db.js'
import { asyncHandler } from '../../shared/errors.js'

export const estimatorRouter = Router()
estimatorRouter.use(requireAuth)

const num = (min: number, max: number) => z.coerce.number().min(min).max(max)
const querySchema = z.object({
  fileBytes: num(1, 1e15),
  hosts: num(1, 1e6),
  originBps: num(1, 1e13),
  hostDownBps: num(1, 1e13),
  hostUpBps: num(0, 1e13),
  rackLinkBps: num(0, 1e14).optional(),
  chunkBytes: num(1, 1e11).optional(),
})

estimatorRouter.get('/estimator', (req, res) => {
  const q = Object.keys(req.query).length > 0 ? querySchema.parse(req.query) : PRODUCTION_EXAMPLE
  res.json({ input: q, bounds: computeBounds({ ...q, rackLinkBps: q.rackLinkBps || undefined }), production: { input: PRODUCTION_EXAMPLE, bounds: computeBounds(PRODUCTION_EXAMPLE) } })
})

estimatorRouter.get(
  '/estimator/runs',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query<{ id: string; version: string; kind: string; strategy: string; seeding: string; params: Record<string, number>; summary: Record<string, unknown> | null; started_at: Date }>(
      `SELECT id, version, kind, strategy, seeding, params, summary, started_at FROM distributions
        WHERE status = 'completed' AND summary IS NOT NULL ORDER BY started_at DESC LIMIT 100`,
    )
    res.json({
      runs: rows.map((r) => {
        const s = r.summary as { timeToAllCompleteS?: number; hostsCompleted?: number; originCopies?: number; boundForStrategyS?: number; bounds?: Record<string, number> } | null
        return {
          id: r.id,
          version: r.version,
          kind: r.kind,
          strategy: r.strategy,
          seeding: r.seeding,
          fileSize: r.params.fileSize,
          chunkSize: r.params.chunkSize,
          hosts: s?.hostsCompleted ?? r.params.hosts,
          originMiBps: r.params.originMiBps,
          hostCapMiBps: r.params.hostCapMiBps,
          rackLinkMiBps: r.params.rackLinkMiBps,
          measuredS: s?.timeToAllCompleteS ?? null,
          boundS: s?.boundForStrategyS ?? null,
          peerBoundS: s?.bounds?.peerLowerBoundSeconds ?? null,
          originOnlyS: s?.bounds?.originOnlySeconds ?? null,
          originCopies: s?.originCopies ?? null,
          startedAt: r.started_at.toISOString(),
        }
      }),
    })
  }),
)
