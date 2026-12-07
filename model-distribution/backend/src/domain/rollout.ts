/**
 * The activation rollout, as pure decisions. The controller probes every host,
 * folds the probes into per-host records with applyProbe(), asks decide() what
 * to do, does it, and persists the result. Keeping this pure is what lets the
 * halt, budget and rollback rules be unit-tested without a fleet.
 *
 * Rules:
 * - Waves run in order; wave 0 is a single canary and needs a person to promote.
 * - A host is activated only if its copy of the target version is staged
 *   (verified, then re-hashed from disk). Verified hosts are staged first.
 * - At most maxUnavailable hosts may be unavailable at once, counting lost,
 *   restarting, unhealthy and mid-activation hosts across the whole fleet.
 * - Any activated host that fails its health checks halts the rollout. With
 *   autoRollback, every host that switched goes back to its own previous
 *   version, which is still staged on its disk.
 * @module domain/rollout
 */
import type { VersionState } from './activation.js'

export type RolloutStatus =
  | 'running'
  | 'awaiting_promotion'
  | 'paused'
  | 'halted'
  | 'rolling_back'
  | 'rolled_back'
  | 'completed'
  | 'cancelled'

export const TERMINAL_ROLLOUT: RolloutStatus[] = ['rolled_back', 'completed', 'cancelled']

export type HostRolloutStatus = 'pending' | 'activating' | 'healthy' | 'failed' | 'skipped' | 'rolling_back' | 'rolled_back'

export interface RolloutPolicy {
  maxUnavailable: number
  /** Consecutive healthy probes before an activated host counts as done. */
  healthyProbes: number
  /** Consecutive unhealthy probes that fail a host. */
  unhealthyProbes: number
  activationTimeoutMs: number
  /** How long a finished wave bakes before the next starts (waves after the canary). */
  bakeMs: number
  autoRollback: boolean
}

export const DEFAULT_POLICY: RolloutPolicy = {
  maxUnavailable: 2,
  healthyProbes: 3,
  unhealthyProbes: 2,
  activationTimeoutMs: 15_000,
  bakeMs: 3000,
  autoRollback: true,
}

export interface HostRolloutRecord {
  hostId: string
  wave: number
  status: HostRolloutStatus
  fromVersion: string | null
  activatedAt: number | null
  healthyStreak: number
  unhealthyStreak: number
  reason?: string
}

export interface Probe {
  reachable: boolean
  available: boolean
  healthy: boolean
  version: string | null
  errorRate?: number
}

export interface HostView {
  hostId: string
  probe: Probe
  /** Lost per the tracker (no heartbeat for a while). One failed probe is not enough to skip a host. */
  lost?: boolean
  /** State of the TARGET version on this host (from its own report). */
  targetState: VersionState | null
  record: HostRolloutRecord
}

export interface RolloutState {
  status: RolloutStatus
  version: string
  currentWave: number
  waves: string[][]
  waveCompletedAt: number | null
  policy: RolloutPolicy
}

export type RolloutAction =
  | { type: 'stage'; hostIds: string[] }
  | { type: 'activate'; hostIds: string[] }
  | { type: 'rollback'; hostIds: string[] }
  | { type: 'event'; kind: string; detail: Record<string, unknown> }

export interface Decision {
  status: RolloutStatus
  currentWave: number
  waveCompletedAt: number | null
  actions: RolloutAction[]
  /** Updated host records (skips, failures). */
  records: HostRolloutRecord[]
  unavailable: number
  blocked: string | null
}

/** Orders hosts round-robin across racks, so a wave never takes out one rack first. */
export function rackRoundRobin(hosts: { id: string; rack: string }[]): string[] {
  const byRack = new Map<string, string[]>()
  for (const h of [...hosts].sort((a, b) => a.id.localeCompare(b.id))) {
    byRack.set(h.rack, [...(byRack.get(h.rack) ?? []), h.id])
  }
  const racks = [...byRack.keys()].sort()
  const out: string[] = []
  for (let i = 0; out.length < hosts.length; i++) {
    for (const r of racks) {
      const id = byRack.get(r)![i]
      if (id) out.push(id)
    }
  }
  return out
}

/** Wave 0 is one canary; later waves reach the given cumulative percentages; the last takes the rest. */
export function planWaves(hosts: { id: string; rack: string }[], percents: number[] = [25, 50, 100]): string[][] {
  const order = rackRoundRobin(hosts)
  if (order.length === 0) return []
  const waves: string[][] = [[order[0]]]
  let taken = 1
  const steps = [...percents.filter((p) => p > 0 && p < 100).sort((a, b) => a - b), 100]
  for (const p of steps) {
    const target = Math.max(taken + 1, Math.ceil((p / 100) * order.length))
    const next = order.slice(taken, Math.min(order.length, target))
    if (next.length > 0) waves.push(next)
    taken += next.length
    if (taken >= order.length) break
  }
  return waves
}

/** Folds one health probe into a host's rollout record. */
export function applyProbe(rec: HostRolloutRecord, probe: Probe, target: string, policy: RolloutPolicy, now: number): HostRolloutRecord {
  const next = { ...rec }
  if (rec.status === 'activating' || rec.status === 'healthy') {
    if (probe.reachable && probe.available && probe.version === target) {
      if (probe.healthy) {
        next.healthyStreak = rec.healthyStreak + 1
        next.unhealthyStreak = 0
      } else {
        next.unhealthyStreak = rec.unhealthyStreak + 1
        next.healthyStreak = 0
      }
    } else if (rec.status === 'healthy' && !probe.reachable) {
      next.unhealthyStreak = rec.unhealthyStreak + 1
      next.healthyStreak = 0
    }
    if (next.unhealthyStreak >= policy.unhealthyProbes) {
      next.status = 'failed'
      next.reason = probe.reachable ? `health check failed (error rate ${((probe.errorRate ?? 0) * 100).toFixed(0)}%)` : 'host stopped answering after activation'
    } else if (rec.status === 'activating' && next.healthyStreak >= policy.healthyProbes) {
      next.status = 'healthy'
    } else if (rec.status === 'activating' && rec.activatedAt !== null && now - rec.activatedAt > policy.activationTimeoutMs) {
      next.status = 'failed'
      next.reason = 'did not become healthy before the activation timeout'
    }
  } else if (rec.status === 'rolling_back') {
    if (probe.reachable && probe.available && probe.version === rec.fromVersion) next.status = 'rolled_back'
  }
  return next
}

function isUnavailable(h: HostView): boolean {
  return !h.probe.reachable || !h.probe.available || !h.probe.healthy || h.record.status === 'activating' || h.record.status === 'rolling_back'
}

export function decide(state: RolloutState, hosts: HostView[], now: number): Decision {
  const byId = new Map(hosts.map((h) => [h.hostId, h]))
  const records = new Map(hosts.map((h) => [h.hostId, { ...h.record }]))
  const actions: RolloutAction[] = []
  const unavailable = hosts.filter(isUnavailable).length
  const out = (patch: Partial<Decision> = {}): Decision => ({
    status: state.status,
    currentWave: state.currentWave,
    waveCompletedAt: state.waveCompletedAt,
    actions,
    records: [...records.values()],
    unavailable,
    blocked: null,
    ...patch,
  })

  if (TERMINAL_ROLLOUT.includes(state.status)) return out()

  if (state.status === 'rolling_back') {
    const toRevert = [...records.values()].filter(
      (r) => (r.status === 'activating' || r.status === 'healthy' || r.status === 'failed') && byId.get(r.hostId)?.probe.reachable,
    )
    for (const r of toRevert) records.set(r.hostId, { ...r, status: 'rolling_back' })
    // A rollback command that was lost is resent: activation is idempotent, and a
    // host that received it is unavailable (restarting) until it serves the old version.
    const resend = [...records.values()].filter((r) => {
      const p = byId.get(r.hostId)?.probe
      return r.status === 'rolling_back' && !toRevert.includes(r) && p?.reachable && p.available && p.version !== r.fromVersion
    })
    const targets = [...toRevert, ...resend].map((r) => r.hostId)
    if (targets.length > 0) actions.push({ type: 'rollback', hostIds: targets })
    const pending = [...records.values()].filter((r) => r.status === 'rolling_back' && byId.get(r.hostId)?.probe.reachable)
    if (pending.length === 0) {
      const unreachable = [...records.values()].filter((r) => r.status === 'rolling_back').map((r) => r.hostId)
      actions.push({ type: 'event', kind: 'rollout_rolled_back', detail: { version: state.version, unreachable } })
      return out({ status: 'rolled_back' })
    }
    return out()
  }

  // Health failures halt the rollout in every live state, paused included.
  const failed = [...records.values()].filter((r) => r.status === 'failed')
  if (failed.length > 0 && state.status !== 'halted') {
    actions.push({
      type: 'event',
      kind: 'rollout_halted',
      detail: { version: state.version, wave: state.currentWave, failed: failed.map((f) => ({ host: f.hostId, reason: f.reason })) },
    })
    if (state.policy.autoRollback) {
      const toRevert = [...records.values()].filter((r) => r.status === 'activating' || r.status === 'healthy' || r.status === 'failed')
      for (const r of toRevert) records.set(r.hostId, { ...r, status: 'rolling_back' })
      actions.push({ type: 'rollback', hostIds: toRevert.map((r) => r.hostId) })
      return out({ status: 'rolling_back' })
    }
    return out({ status: 'halted' })
  }
  if (state.status === 'halted' || state.status === 'awaiting_promotion' || state.status === 'paused') return out()

  // running: stage anything verified, in this wave or later ones.
  const toStage = state.waves
    .slice(state.currentWave)
    .flat()
    .filter((id) => byId.get(id)?.targetState === 'verified' && byId.get(id)?.probe.reachable)
  if (toStage.length > 0) actions.push({ type: 'stage', hostIds: toStage })

  const wave = state.waves[state.currentWave] ?? []
  let blocked: string | null = null
  for (const id of wave) {
    const h = byId.get(id)
    const r = records.get(id)
    if (!h || !r) continue
    if (r.status === 'pending' && h.lost) records.set(id, { ...r, status: 'skipped', reason: 'host lost when its wave ran' })
    else if (r.status === 'pending' && h.probe.version === state.version && h.targetState === 'active') {
      records.set(id, { ...r, status: 'activating', activatedAt: now })
    }
  }
  const ready = (id: string) => byId.get(id)?.targetState === 'staged' && byId.get(id)?.probe.reachable
  const eligible = wave.filter((id) => records.get(id)?.status === 'pending' && ready(id))
  const notReady = wave.filter((id) => records.get(id)?.status === 'pending' && !ready(id))
  const budget = state.policy.maxUnavailable - unavailable
  if (eligible.length > 0 && budget > 0) {
    const batch = eligible.slice(0, budget)
    for (const id of batch) records.set(id, { ...records.get(id)!, status: 'activating', activatedAt: now })
    actions.push({ type: 'activate', hostIds: batch })
  } else if (eligible.length > 0) {
    blocked = `unavailable budget used (${unavailable}/${state.policy.maxUnavailable})`
  }
  if (notReady.length > 0) blocked = `waiting for ${notReady.length} host(s) to verify and stage (or answer): ${notReady.join(', ')}`

  const settled = wave.every((id) => {
    const s = records.get(id)?.status
    return s === 'healthy' || s === 'skipped'
  })
  if (!settled) return out({ blocked })

  if (state.waveCompletedAt === null) {
    actions.push({ type: 'event', kind: 'rollout_wave_done', detail: { version: state.version, wave: state.currentWave } })
  }
  const completedAt = state.waveCompletedAt ?? now
  if (state.currentWave >= state.waves.length - 1) {
    actions.push({ type: 'event', kind: 'rollout_completed', detail: { version: state.version } })
    return out({ status: 'completed', waveCompletedAt: completedAt })
  }
  if (state.currentWave === 0) return out({ status: 'awaiting_promotion', waveCompletedAt: completedAt })
  if (now - completedAt >= state.policy.bakeMs) return out({ currentWave: state.currentWave + 1, waveCompletedAt: null })
  return out({ waveCompletedAt: completedAt, blocked: 'baking' })
}

/** Promotion is idempotent on the wave the person saw. */
export function promote(state: RolloutState, expectedWave: number): { ok: true; next: Pick<RolloutState, 'status' | 'currentWave' | 'waveCompletedAt'> } | { ok: false; reason: string } {
  if (state.status !== 'awaiting_promotion') {
    if (state.currentWave === expectedWave + 1) return { ok: true, next: { status: state.status, currentWave: state.currentWave, waveCompletedAt: state.waveCompletedAt } }
    return { ok: false, reason: `rollout is ${state.status}` }
  }
  if (state.currentWave !== expectedWave) return { ok: false, reason: `rollout is on wave ${state.currentWave}, not ${expectedWave}` }
  return { ok: true, next: { status: 'running', currentWave: state.currentWave + 1, waveCompletedAt: null } }
}
