/**
 * Distributions: start one, list them, read the live view (from the tracker's
 * snapshot in Valkey, falling back to the frozen final view in PostgreSQL),
 * and read the per-chunk transfer records.
 */
import { Router } from 'express'
import { z } from 'zod'
import { readLive } from '../../control/fleet.js'
import { createDistribution } from '../../control/releases.js'
import { requireActor, requireAuth, requireRole } from '../../shared/auth.js'
import { getRedis, keys } from '../../shared/cache.js'
import { pool } from '../../shared/db.js'
import { asyncHandler, HttpError, notFound } from '../../shared/errors.js'
import { recordEvent } from '../../shared/events.js'
import { distributionDto, type DistributionRow } from '../dto.js'

export const distributionsRouter = Router()
distributionsRouter.use(requireAuth)

const createSchema = z
  .object({
    version: z.string().min(1).max(64),
    strategy: z.enum(['rarest-first', 'tree', 'origin-only']).default('rarest-first'),
    seeding: z.enum(['broad', 'few-fast']).default('broad'),
    seedCount: z.number().int().min(1).max(8).default(2),
    tamperManifest: z.boolean().optional(),
  })
  .strict()

distributionsRouter.get(
  '/',
  asyncHandler(async (req, res) => {
    const kind = req.query.kind === 'experiment' ? 'experiment' : req.query.kind === 'all' ? null : 'release'
    const { rows } = await pool.query<DistributionRow>(
      `SELECT * FROM distributions WHERE ($1::text IS NULL OR kind = $1) ORDER BY started_at DESC LIMIT 100`,
      [kind],
    )
    res.json({ distributions: rows.map(distributionDto) })
  }),
)

distributionsRouter.post(
  '/',
  requireActor,
  asyncHandler(async (req, res) => {
    const b = createSchema.parse(req.body)
    if (b.tamperManifest && req.user!.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Only an admin can send a forged manifest')
    const { id, created } = await createDistribution(
      { version: b.version, strategy: b.strategy, seeding: b.seeding, seedCount: b.seedCount, tamperManifest: b.tamperManifest, idempotencyKey: req.get('idempotency-key') ?? null },
      req.user!.id,
    )
    const { rows } = await pool.query<DistributionRow>('SELECT * FROM distributions WHERE id = $1', [id])
    res.status(created ? 201 : 200).json({ distribution: distributionDto(rows[0]), created })
  }),
)

async function load(id: string): Promise<DistributionRow & { final_snapshot: unknown }> {
  // Accepts an id, 'latest', or a version (its most recent distribution), so links can name a version.
  const resolved = id === 'latest' ? await getRedis().get(keys.liveLatest) : id
  const byVersion = !!resolved && !resolved.startsWith('dist_')
  const { rows } = await pool.query<DistributionRow & { final_snapshot: unknown }>(
    !resolved
      ? "SELECT * FROM distributions WHERE kind = 'release' ORDER BY started_at DESC LIMIT 1"
      : byVersion
        ? 'SELECT * FROM distributions WHERE version = $1 ORDER BY started_at DESC LIMIT 1'
        : 'SELECT * FROM distributions WHERE id = $1',
    resolved ? [resolved] : [],
  )
  if (!rows[0]) throw notFound('Distribution')
  return rows[0]
}

distributionsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const d = await load(req.params.id)
    res.json({ distribution: distributionDto(d) })
  }),
)

distributionsRouter.get(
  '/:id/live',
  asyncHandler(async (req, res) => {
    const d = await load(req.params.id)
    const live = await readLive(d.id)
    const view = live ?? d.final_snapshot
    const staleMs = live ? Date.now() - live.at : null
    res.json({ distribution: distributionDto(d), live: view ?? null, stale: d.status === 'running' && (staleMs === null || staleMs > 3000), staleMs })
  }),
)

distributionsRouter.get(
  '/:id/transfers',
  asyncHandler(async (req, res) => {
    const d = await load(req.params.id)
    const limit = Math.min(500, Number(req.query.limit ?? 100))
    const outcome = typeof req.query.outcome === 'string' ? req.query.outcome : null
    const { rows } = await pool.query<{
      id: string
      host_id: string
      chunk_index: number
      source: string
      source_rack: string
      dest_rack: string
      bytes: number
      outcome: string
      reason: string | null
      started_at: Date
      finished_at: Date
    }>(
      `SELECT * FROM transfers WHERE distribution_id = $1 AND ($2::text IS NULL OR outcome = $2) ORDER BY finished_at DESC LIMIT $3`,
      [d.id, outcome, limit],
    )
    const { rows: agg } = await pool.query<{ outcome: string; cross: boolean; n: string; bytes: string }>(
      `SELECT outcome, source_rack <> dest_rack AS cross, count(*) AS n, sum(bytes) AS bytes FROM transfers WHERE distribution_id = $1 GROUP BY 1, 2`,
      [d.id],
    )
    res.json({
      transfers: rows.map((t) => ({
        id: t.id,
        hostId: t.host_id,
        chunk: t.chunk_index,
        source: t.source,
        sourceRack: t.source_rack,
        destRack: t.dest_rack,
        bytes: t.bytes,
        outcome: t.outcome,
        reason: t.reason,
        startedAt: t.started_at.toISOString(),
        finishedAt: t.finished_at.toISOString(),
        ms: t.finished_at.getTime() - t.started_at.getTime(),
      })),
      totals: agg.map((a) => ({ outcome: a.outcome, crossRack: a.cross, count: Number(a.n), bytes: Number(a.bytes) })),
    })
  }),
)

distributionsRouter.post(
  '/:id/cancel',
  requireRole('release_engineer'),
  asyncHandler(async (req, res) => {
    const { rowCount } = await pool.query("UPDATE distributions SET status = 'cancelled', completed_at = now() WHERE id = $1 AND status = 'running'", [req.params.id])
    if (rowCount) await recordEvent('distribution_cancelled', 'api', { distributionId: req.params.id }, { by: req.user!.id })
    res.json({ cancelled: (rowCount ?? 0) > 0 })
  }),
)
