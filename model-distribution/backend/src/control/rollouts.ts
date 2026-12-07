/**
 * Rollout writes from people (via the API): start, promote, pause, resume,
 * roll back. The controller's loop does the work; these only change intent,
 * each guarded by the status it expects so a retry or a double click is a
 * no-op and a stale click is refused.
 * @module control/rollouts
 */
import { DEFAULT_POLICY, planWaves, promote, type RolloutPolicy, type RolloutState, type RolloutStatus } from '../domain/rollout.js'
import { pool, withTransaction } from '../shared/db.js'
import { HttpError } from '../shared/errors.js'
import { recordEvent } from '../shared/events.js'
import { newId } from '../shared/ids.js'
import { getRelease } from './releases.js'

export const ACTIVE_STATUSES: RolloutStatus[] = ['running', 'awaiting_promotion', 'paused', 'halted', 'rolling_back']

export interface RolloutInput {
  version: string
  maxUnavailable?: number
  wavePercents?: number[]
  bakeSeconds?: number
  autoRollback?: boolean
  idempotencyKey?: string | null
}

export async function startRollout(input: RolloutInput, userId: string | null): Promise<{ id: string; created: boolean }> {
  const release = await getRelease(input.version)
  if (!release || release.kind !== 'release') throw new HttpError(404, 'NOT_FOUND', `no release ${input.version}`)
  const policy: RolloutPolicy = {
    ...DEFAULT_POLICY,
    maxUnavailable: input.maxUnavailable ?? DEFAULT_POLICY.maxUnavailable,
    bakeMs: (input.bakeSeconds ?? DEFAULT_POLICY.bakeMs / 1000) * 1000,
    autoRollback: input.autoRollback ?? true,
  }
  const existing = async () => {
    const { rows } = await pool.query<{ id: string; version: string }>(`SELECT id, version FROM rollouts WHERE status = ANY($1::text[]) LIMIT 1`, [ACTIVE_STATUSES])
    return rows[0]
  }
  const active = await existing()
  if (active) {
    if (active.version === input.version) return { id: active.id, created: false }
    throw new HttpError(409, 'ROLLOUT_IN_PROGRESS', `rollout ${active.id} of ${active.version} is still in progress`, { rolloutId: active.id })
  }
  const { rows: hosts } = await pool.query<{ id: string; rack: string; current_version: string | null }>('SELECT id, rack, current_version FROM hosts ORDER BY id')
  const waves = planWaves(hosts, input.wavePercents ?? [25, 50, 100])
  const id = newId('roll')
  try {
    await withTransaction(async (c) => {
      await c.query(
        `INSERT INTO rollouts (id, release_id, version, status, current_wave, waves, policy, idempotency_key, created_by)
         VALUES ($1, $2, $3, 'running', 0, $4, $5, $6, $7)`,
        [id, release.id, release.version, JSON.stringify(waves), JSON.stringify(policy), input.idempotencyKey ?? null, userId],
      )
      for (const [wave, ids] of waves.entries()) {
        for (const hostId of ids) {
          const from = hosts.find((h) => h.id === hostId)?.current_version ?? null
          await c.query(`INSERT INTO rollout_hosts (rollout_id, host_id, wave, status, from_version) VALUES ($1, $2, $3, 'pending', $4)`, [id, hostId, wave, from])
        }
      }
    })
  } catch (err) {
    if ((err as { code?: string }).code === '23505') {
      const again = await existing()
      if (again?.version === input.version) return { id: again.id, created: false }
      throw new HttpError(409, 'ROLLOUT_IN_PROGRESS', 'another rollout started at the same moment')
    }
    throw err
  }
  await recordEvent('rollout_started', 'api', { rolloutId: id }, { version: release.version, waves: waves.map((w) => w.length), maxUnavailable: policy.maxUnavailable, by: userId })
  return { id, created: true }
}

interface RolloutRow {
  id: string
  version: string
  status: RolloutStatus
  current_wave: number
  waves: string[][]
  policy: RolloutPolicy
  wave_completed_at: Date | null
}

async function load(id: string): Promise<RolloutRow> {
  const { rows } = await pool.query<RolloutRow>('SELECT id, version, status, current_wave, waves, policy, wave_completed_at FROM rollouts WHERE id = $1', [id])
  if (!rows[0]) throw new HttpError(404, 'NOT_FOUND', 'rollout not found')
  return rows[0]
}

async function transition(id: string, from: RolloutStatus[], to: RolloutStatus, extra = ''): Promise<boolean> {
  const { rowCount } = await pool.query(`UPDATE rollouts SET status = $2, updated_at = now() ${extra} WHERE id = $1 AND status = ANY($3::text[])`, [id, to, from])
  return (rowCount ?? 0) > 0
}

export async function promoteRollout(id: string, expectedWave: number, userId: string): Promise<void> {
  const r = await load(id)
  const state: RolloutState = { status: r.status, version: r.version, currentWave: r.current_wave, waves: r.waves, waveCompletedAt: null, policy: r.policy }
  const result = promote(state, expectedWave)
  if (!result.ok) throw new HttpError(409, 'CANNOT_PROMOTE', result.reason)
  if (result.next.currentWave === r.current_wave) return
  const { rowCount } = await pool.query(
    `UPDATE rollouts SET status = 'running', current_wave = $2, wave_completed_at = NULL, updated_at = now() WHERE id = $1 AND status = 'awaiting_promotion' AND current_wave = $3`,
    [id, result.next.currentWave, expectedWave],
  )
  if (rowCount) await recordEvent('rollout_promoted', 'api', { rolloutId: id }, { toWave: result.next.currentWave, by: userId })
}

export async function pauseRollout(id: string, userId: string): Promise<void> {
  const r = await load(id)
  if (r.status === 'paused') return
  if (!(await transition(id, ['running', 'awaiting_promotion'], 'paused'))) throw new HttpError(409, 'CANNOT_PAUSE', `rollout is ${r.status}`)
  await recordEvent('rollout_paused', 'api', { rolloutId: id }, { by: userId })
}

export async function resumeRollout(id: string, userId: string): Promise<void> {
  const r = await load(id)
  if (r.status === 'running') return
  if (!(await transition(id, ['paused'], 'running'))) throw new HttpError(409, 'CANNOT_RESUME', `rollout is ${r.status}`)
  await recordEvent('rollout_resumed', 'api', { rolloutId: id }, { by: userId })
}

export async function rollbackRollout(id: string, userId: string): Promise<void> {
  const r = await load(id)
  if (r.status === 'rolling_back' || r.status === 'rolled_back') return
  if (!(await transition(id, ['running', 'awaiting_promotion', 'paused', 'halted'], 'rolling_back', ", halted_reason = COALESCE(halted_reason, 'manual rollback')"))) {
    throw new HttpError(409, 'CANNOT_ROLL_BACK', `rollout is ${r.status}`)
  }
  await recordEvent('rollout_rollback_requested', 'api', { rolloutId: id }, { by: userId })
}
