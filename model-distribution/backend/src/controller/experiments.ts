/**
 * The experiment runner: trials run one after another against the real fleet.
 * Each trial purges the experiment payload from every host (so every trial
 * starts cold), applies the trial's straggler if any, starts a distribution
 * with the trial's strategy and seeding, waits for it, and records its summary.
 * All progress is in the experiments row, so a restarted controller carries on
 * from the next unfinished trial.
 * @module controller/experiments
 */
import { hostCall, registry } from '../control/fleet.js'
import { createDistribution, ensureRelease } from '../control/releases.js'
import type { DistSummary } from '../control/summary.js'
import { config } from '../shared/config.js'
import { pool } from '../shared/db.js'
import { recordEvent } from '../shared/events.js'
import { sleep } from '../shared/http.js'
import { logger } from '../shared/logger.js'
import type { SeedingName, StrategyName } from '../strategies/index.js'

export interface Trial {
  label: string
  strategy: StrategyName
  seeding: SeedingName
  seedCount?: number
  /** Host whose cap is cut for this trial (a straggler). */
  straggler?: string | null
}

export interface ExperimentParams {
  fileSizeMiB: number
  chunkKiB: number
  stragglerMiBps?: number
}

interface ExperimentRow {
  id: string
  name: string
  kind: string
  params: ExperimentParams
  trials: Trial[]
  status: string
  current_trial: number
  results: unknown[]
  created_by: string | null
}

export function experimentVersion(p: ExperimentParams): string {
  return `exp-${p.fileSizeMiB}m-${p.chunkKiB}k`
}

async function purgeEverywhere(version: string): Promise<void> {
  const hosts = await registry()
  await Promise.all(hosts.map((h) => hostCall(h, '/v1/purge', { version }, 5000).catch(() => undefined)))
}

async function setCap(hostId: string, mibps: number, slowed: boolean): Promise<void> {
  const h = (await registry()).find((x) => x.id === hostId)
  if (h) await hostCall(h, '/v1/admin/cap', { mibps, slowed }).catch(() => undefined)
}

export async function tickExperiments(): Promise<void> {
  const { rows } = await pool.query<ExperimentRow>("SELECT * FROM experiments WHERE status IN ('queued', 'running') ORDER BY created_at LIMIT 1")
  const exp = rows[0]
  if (!exp) return
  if (exp.status === 'queued') {
    await pool.query("UPDATE experiments SET status = 'running' WHERE id = $1", [exp.id])
    await recordEvent('experiment_started', 'controller', {}, { experimentId: exp.id, name: exp.name, trials: exp.trials.length })
  }
  const version = experimentVersion(exp.params)
  const i = exp.current_trial
  if (i >= exp.trials.length) {
    await purgeEverywhere(version)
    await pool.query("UPDATE experiments SET status = 'completed', completed_at = now() WHERE id = $1", [exp.id])
    await recordEvent('experiment_completed', 'controller', {}, { experimentId: exp.id, name: exp.name })
    return
  }
  const trial = exp.trials[i]
  const { rows: dists } = await pool.query<{ id: string; status: string; summary: DistSummary | null }>(
    'SELECT id, status, summary FROM distributions WHERE experiment_id = $1 AND trial_index = $2 ORDER BY started_at DESC LIMIT 1',
    [exp.id, i],
  )
  const d = dists[0]
  if (!d) {
    const { rows: busy } = await pool.query("SELECT 1 FROM distributions WHERE status = 'running' LIMIT 1")
    if (busy.length > 0) return // wait for whatever is running to finish
    await ensureRelease(
      { version, fileSize: exp.params.fileSizeMiB * 1024 * 1024, chunkSize: exp.params.chunkKiB * 1024, kind: 'experiment', notes: 'experiment payload' },
      exp.created_by,
    )
    await purgeEverywhere(version)
    if (trial.straggler) await setCap(trial.straggler, exp.params.stragglerMiBps ?? 0.5, true)
    await sleep(2500) // let one heartbeat round tell the tracker every host is empty
    await createDistribution(
      { version, strategy: trial.strategy, seeding: trial.seeding, seedCount: trial.seedCount ?? 2, kind: 'experiment', experimentId: exp.id, trialIndex: i, idempotencyKey: `${exp.id}:${i}` },
      exp.created_by,
    )
    logger.info({ experiment: exp.id, trial: trial.label }, 'trial started')
    return
  }
  if (d.status === 'running') return
  if (trial.straggler) await setCap(trial.straggler, config.net.hostCapMiBps, false)
  const result = { trial: i, label: trial.label, strategy: trial.strategy, seeding: trial.seeding, straggler: trial.straggler ?? null, distributionId: d.id, status: d.status, summary: d.summary }
  await pool.query('UPDATE experiments SET results = results || $2::jsonb, current_trial = current_trial + 1 WHERE id = $1 AND current_trial = $3', [
    exp.id,
    JSON.stringify([result]),
    i,
  ])
  await recordEvent('experiment_trial_done', 'controller', { distributionId: d.id }, { experimentId: exp.id, label: trial.label, seconds: d.summary?.timeToAllCompleteS ?? null })
}
