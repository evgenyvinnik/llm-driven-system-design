/**
 * The dashboard's one call, and the event log.
 */
import { Router } from 'express'
import { readFleet } from '../../control/fleet.js'
import { requireAuth } from '../../shared/auth.js'
import { getRedis, keys } from '../../shared/cache.js'
import { pool } from '../../shared/db.js'
import { asyncHandler } from '../../shared/errors.js'
import { eventDto, rolloutDto, type EventRow, type RolloutRow } from '../dto.js'

export const overviewRouter = Router()
overviewRouter.use(requireAuth)

overviewRouter.get(
  '/overview',
  asyncHandler(async (_req, res) => {
    const fleet = await readFleet()
    const latestId = await getRedis().get(keys.liveLatest)
    const { rows: rollouts } = await pool.query<RolloutRow>('SELECT * FROM rollouts ORDER BY created_at DESC LIMIT 1')
    const { rows: counts } = await pool.query<{ releases: string; distributions: string; experiments: string; caught: string }>(
      `SELECT (SELECT count(*) FROM releases WHERE kind = 'release') AS releases,
              (SELECT count(*) FROM distributions) AS distributions,
              (SELECT count(*) FROM experiments WHERE status = 'completed') AS experiments,
              (SELECT count(*) FROM transfers WHERE outcome = 'corrupt') AS caught`,
    )
    const versions = new Map<string, number>()
    for (const h of fleet?.hosts ?? []) if (h.current) versions.set(h.current, (versions.get(h.current) ?? 0) + 1)
    res.json({
      fleet: {
        hosts: fleet?.hosts.length ?? 0,
        live: fleet?.hosts.filter((h) => h.live).length ?? 0,
        stale: !fleet || Date.now() - fleet.at > 3000,
        activeVersions: [...versions.entries()].map(([version, hosts]) => ({ version, hosts })).sort((a, b) => b.hosts - a.hosts),
      },
      latestDistributionId: latestId,
      latestRollout: rollouts[0] ? rolloutDto(rollouts[0]) : null,
      counts: {
        releases: Number(counts[0].releases),
        distributions: Number(counts[0].distributions),
        experiments: Number(counts[0].experiments),
        corruptCaught: Number(counts[0].caught),
      },
    })
  }),
)

overviewRouter.get(
  '/events',
  asyncHandler(async (req, res) => {
    const limit = Math.min(300, Number(req.query.limit ?? 50))
    const dist = typeof req.query.distributionId === 'string' ? req.query.distributionId : null
    const roll = typeof req.query.rolloutId === 'string' ? req.query.rolloutId : null
    const kinds = typeof req.query.kinds === 'string' ? req.query.kinds.split(',') : null
    const { rows } = await pool.query<EventRow>(
      `SELECT * FROM events WHERE ($1::text IS NULL OR distribution_id = $1) AND ($2::text IS NULL OR rollout_id = $2)
         AND ($3::text[] IS NULL OR kind = ANY($3::text[])) ORDER BY at DESC, id DESC LIMIT $4`,
      [dist, roll, kinds, limit],
    )
    res.json({ events: rows.map(eventDto) })
  }),
)
