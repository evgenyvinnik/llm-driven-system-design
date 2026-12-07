/**
 * Experiments: a queued list of trials (strategy or seeding comparisons) the
 * controller runs one by one against the real fleet.
 */
import { Router } from 'express'
import { z } from 'zod'
import { requireActor, requireAuth } from '../../shared/auth.js'
import { config } from '../../shared/config.js'
import { pool } from '../../shared/db.js'
import { asyncHandler, notFound } from '../../shared/errors.js'
import { newId } from '../../shared/ids.js'
import { experimentDto, type ExperimentRow } from '../dto.js'

export const experimentsRouter = Router()
experimentsRouter.use(requireAuth)

const trialSchema = z.object({
  label: z.string().min(1).max(60),
  strategy: z.enum(['rarest-first', 'tree', 'origin-only']),
  seeding: z.enum(['broad', 'few-fast']).default('broad'),
  seedCount: z.number().int().min(1).max(8).optional(),
  straggler: z.string().regex(/^h\d{2}$/).nullable().optional(),
})

const createSchema = z
  .object({
    name: z.string().min(1).max(80),
    kind: z.enum(['strategy', 'seeding']),
    fileSizeMiB: z.number().int().min(4).max(64).default(config.release.experimentSizeMiB),
    chunkKiB: z.number().int().refine((v) => [256, 512, 1024].includes(v)).default(config.release.experimentChunkKiB),
    stragglerMiBps: z.number().min(0.1).max(4).optional(),
    trials: z.array(trialSchema).min(1).max(8).optional(),
  })
  .strict()

/** The two comparisons the brief asks for, when the caller doesn't list trials. */
export function defaultTrials(kind: 'strategy' | 'seeding') {
  if (kind === 'seeding') {
    return [
      { label: 'seed 2 hosts fast', strategy: 'rarest-first', seeding: 'few-fast', seedCount: 2 },
      { label: 'spread broadly', strategy: 'rarest-first', seeding: 'broad' },
    ]
  }
  return [
    { label: 'rarest-first', strategy: 'rarest-first', seeding: 'broad' },
    { label: 'tree fan-out', strategy: 'tree', seeding: 'broad' },
    { label: 'rarest-first + straggler', strategy: 'rarest-first', seeding: 'broad', straggler: 'h05' },
    { label: 'tree + straggler', strategy: 'tree', seeding: 'broad', straggler: 'h05' },
    { label: 'origin only', strategy: 'origin-only', seeding: 'broad' },
  ]
}

experimentsRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query<ExperimentRow>('SELECT * FROM experiments ORDER BY created_at DESC LIMIT 50')
    res.json({ experiments: rows.map(experimentDto) })
  }),
)

experimentsRouter.post(
  '/',
  requireActor,
  asyncHandler(async (req, res) => {
    const b = createSchema.parse(req.body)
    const id = newId('exp')
    const params = { fileSizeMiB: b.fileSizeMiB, chunkKiB: b.chunkKiB, stragglerMiBps: b.stragglerMiBps ?? 0.5 }
    const { rows } = await pool.query<ExperimentRow>(
      `INSERT INTO experiments (id, name, kind, params, trials, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [id, b.name, b.kind, JSON.stringify(params), JSON.stringify(b.trials ?? defaultTrials(b.kind)), req.user!.id],
    )
    res.status(201).json({ experiment: experimentDto(rows[0]) })
  }),
)

experimentsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const { rows } = await pool.query<ExperimentRow>('SELECT * FROM experiments WHERE id = $1', [req.params.id])
    if (!rows[0]) throw notFound('Experiment')
    res.json({ experiment: experimentDto(rows[0]) })
  }),
)
