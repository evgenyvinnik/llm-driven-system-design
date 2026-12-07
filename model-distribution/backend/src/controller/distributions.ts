/**
 * Distribution lifecycle. A distribution completes when every live host holds
 * every chunk verified (hosts that stopped heartbeating are excluded, listed as
 * lost, and catch up when they return). It fails if every live host rejected
 * the manifest, or if it runs past DISTRIBUTION_TIMEOUT_S. Completion freezes
 * the final live view and the summary into PostgreSQL.
 *
 * Note what completion is NOT: the new version is on disk, verified, and
 * nothing is serving it. Activation is a separate rollout.
 * @module controller/distributions
 */
import { origin, readLive } from '../control/fleet.js'
import { summarize, type DistParams } from '../control/summary.js'
import { config } from '../shared/config.js'
import { pool } from '../shared/db.js'
import { recordEvent } from '../shared/events.js'
import { logger } from '../shared/logger.js'

const DONE_STATES = new Set(['verified', 'staged', 'active'])

export async function checkDistributions(): Promise<void> {
  const { rows } = await pool.query<{ id: string; version: string; kind: string; started_at: Date; params: DistParams; manifest_override: unknown }>(
    "SELECT id, version, kind, started_at, params, manifest_override FROM distributions WHERE status = 'running'",
  )
  for (const d of rows) {
    const live = await readLive(d.id)
    const ageS = (Date.now() - d.started_at.getTime()) / 1000
    if (!live || Date.now() - live.at > 3000 || live.trackerStartedAt > Date.now() - config.tracker.hostTimeoutMs) {
      // No fresh view (tracker restarting, or it hasn't heard every host yet): wait, unless it's hopeless.
      if (ageS > config.controller.distributionTimeoutS) await finish(d, live, 'failed', 'timed out without a tracker view')
      continue
    }
    const liveHosts = live.hosts.filter((h) => h.live)
    if (liveHosts.length === 0) continue
    const rejected = liveHosts.filter((h) => h.state === 'rejected')
    if (rejected.length === liveHosts.length) {
      await finish(d, live, 'failed', `manifest rejected by all ${rejected.length} live hosts before any fetch`)
      continue
    }
    const complete = liveHosts.filter((h) => h.haveCount === live.chunkCount && DONE_STATES.has(h.state))
    if (complete.length + rejected.length === liveHosts.length) {
      await finish(d, live, 'completed')
    } else if (ageS > config.controller.distributionTimeoutS) {
      await finish(d, live, 'failed', `timed out with ${complete.length}/${liveHosts.length} hosts complete`)
    }
  }
}

async function finish(
  d: { id: string; version: string; kind: string; started_at: Date; params: DistParams },
  live: Awaited<ReturnType<typeof readLive>>,
  outcome: 'completed' | 'failed',
  reason?: string,
): Promise<void> {
  let originBytes = 0
  try {
    originBytes = (await origin<{ distributionBytes: number }>(`/v1/stats?distributionId=${d.id}`, undefined, 3000)).distributionBytes
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'origin stats unavailable for summary')
  }
  const summary = live ? summarize(live, d.params, d.started_at.getTime(), originBytes, outcome, reason) : { outcome, reason }
  const { rowCount } = await pool.query(
    `UPDATE distributions SET status = $2, completed_at = now(), summary = $3, final_snapshot = $4 WHERE id = $1 AND status = 'running'`,
    [d.id, outcome, JSON.stringify(summary), live ? JSON.stringify(live) : null],
  )
  if (rowCount === 0) return
  await recordEvent(outcome === 'completed' ? 'distribution_completed' : 'distribution_failed', 'controller', { distributionId: d.id }, {
    version: d.version,
    reason,
    seconds: 'timeToAllCompleteS' in summary ? summary.timeToAllCompleteS : null,
    originCopies: 'originCopies' in summary ? Number(summary.originCopies.toFixed(2)) : null,
    hostsLost: 'hostsLost' in summary ? summary.hostsLost : [],
  })
  logger.info({ id: d.id, outcome, reason }, 'distribution finished')
}
