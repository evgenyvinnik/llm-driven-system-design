/**
 * The rollout loop. Every tick: probe every host's health, fold the probes into
 * the per-host records, ask domain/rollout.decide() what to do, do it (stage,
 * activate, roll back), and write the result back with a compare-and-set on the
 * status and wave, so a person's pause or rollback made during the tick wins.
 *
 * A controller that dies mid-tick loses nothing: the next tick re-reads the
 * rollout, and the hosts' own reports (their current version, from health
 * probes) say what actually happened to any activation it had sent.
 * @module controller/rollouts
 */
import { hostCall, probe, registry, type RegistryHost } from '../control/fleet.js'
import { ACTIVE_STATUSES } from '../control/rollouts.js'
import type { VersionState } from '../domain/activation.js'
import {
  applyProbe,
  decide,
  TERMINAL_ROLLOUT,
  type HostRolloutRecord,
  type HostView,
  type Probe,
  type RolloutPolicy,
  type RolloutState,
  type RolloutStatus,
} from '../domain/rollout.js'
import { pool } from '../shared/db.js'
import { recordEvent } from '../shared/events.js'
import { FleetCallError } from '../shared/http.js'
import { logger } from '../shared/logger.js'
import { rolloutActions } from '../shared/metrics.js'

interface RolloutRow {
  id: string
  version: string
  status: RolloutStatus
  current_wave: number
  waves: string[][]
  policy: RolloutPolicy
  wave_completed_at: Date | null
}

interface HostRow {
  host_id: string
  wave: number
  status: HostRolloutRecord['status']
  from_version: string | null
  activated_at: Date | null
  healthy_streak: number
  unhealthy_streak: number
  reason: string | null
}

/** Stage responses arrive before the tracker's next host_versions write; remember them. */
const stagedSeen = new Set<string>()

const UNREACHABLE: Probe = { reachable: false, available: false, healthy: false, version: null }

export async function tickRollouts(): Promise<void> {
  const { rows } = await pool.query<RolloutRow>('SELECT id, version, status, current_wave, waves, policy, wave_completed_at FROM rollouts WHERE status = ANY($1::text[])', [
    ACTIVE_STATUSES,
  ])
  if (rows.length === 0) return
  const hosts = await registry()
  const probes = new Map(await Promise.all(hosts.map(async (h) => [h.id, await probe(h)] as const)))
  // If most of the fleet is unreachable at once, the likelier fault is ours (a partition, or this
  // process stalled): hold, rather than count every host unavailable and halt a healthy rollout.
  const unreachable = [...probes.values()].filter((p) => !p.reachable).length
  if (hosts.length > 2 && unreachable > hosts.length / 2) {
    logger.warn({ unreachable, of: hosts.length }, 'most hosts unreachable from the controller; holding rollouts this tick')
    await pool.query('UPDATE rollouts SET blocked = $2, updated_at = now() WHERE id = ANY($1::text[])', [rows.map((r) => r.id), `holding: controller reaches only ${hosts.length - unreachable}/${hosts.length} hosts`])
    return
  }
  for (const r of rows) await tickOne(r, hosts, probes)
}

async function tickOne(r: RolloutRow, hosts: RegistryHost[], probes: Map<string, Probe>): Promise<void> {
  const now = Date.now()
  const { rows: hr } = await pool.query<HostRow>('SELECT * FROM rollout_hosts WHERE rollout_id = $1', [r.id])
  const { rows: hv } = await pool.query<{ host_id: string; state: VersionState }>('SELECT host_id, state FROM host_versions WHERE version = $1', [r.version])
  const reported = new Map(hv.map((x) => [x.host_id, x.state]))
  const views: HostView[] = hr.map((row) => {
    const p = probes.get(row.host_id) ?? UNREACHABLE
    let targetState: VersionState | null = reported.get(row.host_id) ?? null
    if (p.version === r.version) targetState = 'active'
    else if (targetState === 'active') targetState = 'staged' // switched away; the report lags
    else if (targetState === 'verified' && stagedSeen.has(`${row.host_id}:${r.version}`)) targetState = 'staged'
    const record: HostRolloutRecord = {
      hostId: row.host_id,
      wave: row.wave,
      status: row.status,
      fromVersion: row.from_version,
      activatedAt: row.activated_at?.getTime() ?? null,
      healthyStreak: row.healthy_streak,
      unhealthyStreak: row.unhealthy_streak,
      reason: row.reason ?? undefined,
    }
    const lost = !p.reachable && hosts.find((h) => h.id === row.host_id)?.status === 'lost'
    return { hostId: row.host_id, probe: p, targetState, lost, record: applyProbe(record, p, r.version, r.policy, now) }
  })
  const state: RolloutState = {
    status: r.status,
    version: r.version,
    currentWave: r.current_wave,
    waves: r.waves,
    waveCompletedAt: r.wave_completed_at?.getTime() ?? null,
    policy: r.policy,
  }
  const decision = decide(state, views, now)
  const records = new Map(decision.records.map((x) => [x.hostId, x]))
  const byId = new Map(hosts.map((h) => [h.id, h]))
  let haltedReason: string | null = null

  for (const action of decision.actions) {
    if (action.type === 'event') {
      if (action.kind === 'rollout_halted') {
        const failed = (action.detail.failed as { host: string; reason?: string }[]) ?? []
        haltedReason = failed.map((f) => `${f.host}: ${f.reason ?? 'failed'}`).join('; ')
      }
      rolloutActions.inc({ action: action.kind.replace('rollout_', '') })
      await recordEvent(action.kind, 'controller', { rolloutId: r.id }, action.detail)
      continue
    }
    rolloutActions.inc({ action: action.type }, action.hostIds.length)
    await Promise.all(
      action.hostIds.map(async (id) => {
        const host = byId.get(id)
        const rec = records.get(id)
        if (!host || !rec) return
        try {
          if (action.type === 'stage') {
            const res = await hostCall<{ state: string }>(host, '/v1/stage', { version: r.version }, 20_000)
            if (res.state === 'staged' || res.state === 'active') stagedSeen.add(`${id}:${r.version}`)
          } else if (action.type === 'activate') {
            rec.fromVersion = probes.get(id)?.version ?? rec.fromVersion
            await hostCall(host, '/v1/activate', { version: r.version })
            await recordEvent('host_activation_started', 'controller', { rolloutId: r.id, hostId: id }, { version: r.version, from: rec.fromVersion, wave: rec.wave })
          } else {
            await hostCall(host, '/v1/activate', { version: rec.fromVersion })
            await recordEvent('host_rolled_back', 'controller', { rolloutId: r.id, hostId: id }, { to: rec.fromVersion, from: r.version })
          }
        } catch (err) {
          const code = err instanceof FleetCallError ? err.code : 'ERROR'
          if (action.type === 'activate') {
            // The host refused (e.g. NOT_VERIFIED) or was unreachable: it stays pending, nothing changed on it.
            records.set(id, { ...rec, status: 'pending', activatedAt: null, reason: `activation refused: ${code}` })
          }
          if (action.type === 'stage') stagedSeen.delete(`${id}:${r.version}`)
          await recordEvent(`${action.type}_failed`, 'controller', { rolloutId: r.id, hostId: id }, { code, message: (err as Error).message })
        }
      }),
    )
  }

  const terminal = TERMINAL_ROLLOUT.includes(decision.status)
  const { rowCount } = await pool.query(
    `UPDATE rollouts SET status = $2, current_wave = $3, wave_completed_at = $4, blocked = $5,
            max_unavailable_observed = GREATEST(max_unavailable_observed, $6),
            halted_reason = COALESCE($7, halted_reason), updated_at = now(),
            finished_at = CASE WHEN $8 THEN now() ELSE finished_at END
      WHERE id = $1 AND status = $9 AND current_wave = $10`,
    [
      r.id,
      decision.status,
      decision.currentWave,
      decision.waveCompletedAt ? new Date(decision.waveCompletedAt) : null,
      decision.blocked,
      decision.unavailable,
      haltedReason,
      terminal,
      r.status,
      r.current_wave,
    ],
  )
  if (rowCount === 0) logger.info({ rollout: r.id }, 'rollout changed by a person during the tick; their change wins')
  for (const rec of records.values()) {
    await pool.query(
      `UPDATE rollout_hosts SET status = $3, from_version = $4, activated_at = $5, healthy_streak = $6, unhealthy_streak = $7, reason = $8,
              last_probe = $9, updated_at = now()
        WHERE rollout_id = $1 AND host_id = $2`,
      [r.id, rec.hostId, rec.status, rec.fromVersion, rec.activatedAt ? new Date(rec.activatedAt) : null, rec.healthyStreak, rec.unhealthyStreak, rec.reason ?? null, JSON.stringify(probes.get(rec.hostId) ?? UNREACHABLE)],
    )
  }
}
