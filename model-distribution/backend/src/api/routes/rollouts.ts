/**
 * Rollouts: start (a canary first), promote, pause, resume, roll back. The
 * controller does the work; these record intent.
 */
import { Router } from 'express'
import { z } from 'zod'
import { promoteRollout, pauseRollout, resumeRollout, rollbackRollout, startRollout } from '../../control/rollouts.js'
import { requireActor, requireAuth } from '../../shared/auth.js'
import { pool } from '../../shared/db.js'
import { asyncHandler, notFound } from '../../shared/errors.js'
import { rolloutDto, type RolloutHostRow, type RolloutRow } from '../dto.js'

export const rolloutsRouter = Router()
rolloutsRouter.use(requireAuth)

const startSchema = z
  .object({
    version: z.string().min(1).max(64),
    maxUnavailable: z.number().int().min(1).max(10).default(2),
    wavePercents: z.array(z.number().min(1).max(100)).max(6).optional(),
    bakeSeconds: z.number().min(0).max(120).default(3),
    autoRollback: z.boolean().default(true),
  })
  .strict()

async function load(id: string) {
  // An id, 'latest', or a version (its most recent rollout).
  const sql =
    id === 'latest'
      ? 'SELECT * FROM rollouts ORDER BY created_at DESC LIMIT 1'
      : id.startsWith('roll_')
        ? 'SELECT * FROM rollouts WHERE id = $1'
        : 'SELECT * FROM rollouts WHERE version = $1 ORDER BY created_at DESC LIMIT 1'
  const { rows } = await pool.query<RolloutRow>(sql, id === 'latest' ? [] : [id])
  if (!rows[0]) throw notFound('Rollout')
  const { rows: hosts } = await pool.query<RolloutHostRow>('SELECT * FROM rollout_hosts WHERE rollout_id = $1 ORDER BY wave, host_id', [rows[0].id])
  return rolloutDto(rows[0], hosts)
}

rolloutsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query<RolloutRow>('SELECT * FROM rollouts ORDER BY created_at DESC LIMIT 50')
    res.json({ rollouts: rows.map((r) => rolloutDto(r)) })
  }),
)

rolloutsRouter.post(
  '/',
  requireActor,
  asyncHandler(async (req, res) => {
    const b = startSchema.parse(req.body)
    const { id, created } = await startRollout({ ...b, idempotencyKey: req.get('idempotency-key') ?? null }, req.user!.id)
    res.status(created ? 201 : 200).json({ rollout: await load(id), created })
  }),
)

rolloutsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    res.json({ rollout: await load(req.params.id) })
  }),
)

rolloutsRouter.post(
  '/:id/promote',
  requireActor,
  asyncHandler(async (req, res) => {
    const { expectedWave } = z.object({ expectedWave: z.number().int().min(0) }).strict().parse(req.body)
    await promoteRollout(req.params.id, expectedWave, req.user!.id)
    res.json({ rollout: await load(req.params.id) })
  }),
)

for (const [path, fn] of [
  ['pause', pauseRollout],
  ['resume', resumeRollout],
  ['rollback', rollbackRollout],
] as const) {
  rolloutsRouter.post(
    `/:id/${path}`,
    requireActor,
    asyncHandler(async (req, res) => {
      await fn(req.params.id, req.user!.id)
      res.json({ rollout: await load(req.params.id) })
    }),
  )
}
