/**
 * Row → DTO mapping. Handlers never return raw rows: column names stay in SQL,
 * the API speaks camelCase, and timestamps are ISO strings.
 * @module api/dto
 */
import type { ReleaseRow } from '../control/releases.js'

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null)

export function releaseDto(r: ReleaseRow) {
  return {
    id: r.id,
    version: r.version,
    kind: r.kind,
    artifact: r.artifact,
    fileSize: Number(r.file_size),
    chunkSize: r.chunk_size,
    chunkCount: r.chunk_count,
    rootHash: r.root_hash,
    keyId: r.key_id,
    healthFaultRate: r.health_fault_rate,
    notes: r.notes,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
  }
}

export interface DistributionRow {
  id: string
  release_id: string
  version: string
  kind: string
  strategy: string
  seeding: string
  seeds: string[]
  status: string
  params: Record<string, unknown>
  manifest_override: unknown
  experiment_id: string | null
  trial_index: number | null
  summary: unknown
  created_by: string | null
  started_at: Date
  completed_at: Date | null
}

export function distributionDto(d: DistributionRow) {
  return {
    id: d.id,
    releaseId: d.release_id,
    version: d.version,
    kind: d.kind,
    strategy: d.strategy,
    seeding: d.seeding,
    seeds: d.seeds,
    status: d.status,
    params: d.params,
    forgedManifest: d.manifest_override !== null,
    experimentId: d.experiment_id,
    trialIndex: d.trial_index,
    summary: d.summary,
    createdBy: d.created_by,
    startedAt: iso(d.started_at),
    completedAt: iso(d.completed_at),
  }
}

export interface EventRow {
  id: string
  at: Date
  kind: string
  source: string
  distribution_id: string | null
  rollout_id: string | null
  host_id: string | null
  detail: Record<string, unknown>
}

export function eventDto(e: EventRow) {
  return { id: Number(e.id), at: iso(e.at), kind: e.kind, source: e.source, distributionId: e.distribution_id, rolloutId: e.rollout_id, hostId: e.host_id, detail: e.detail }
}

export interface RolloutRow {
  id: string
  release_id: string
  version: string
  status: string
  current_wave: number
  waves: string[][]
  policy: Record<string, unknown>
  wave_completed_at: Date | null
  blocked: string | null
  max_unavailable_observed: number
  halted_reason: string | null
  created_by: string | null
  created_at: Date
  updated_at: Date
  finished_at: Date | null
}

export interface RolloutHostRow {
  host_id: string
  wave: number
  status: string
  from_version: string | null
  activated_at: Date | null
  healthy_streak: number
  unhealthy_streak: number
  reason: string | null
  last_probe: Record<string, unknown> | null
  updated_at: Date
}

export function rolloutDto(r: RolloutRow, hosts: RolloutHostRow[] = []) {
  return {
    id: r.id,
    releaseId: r.release_id,
    version: r.version,
    status: r.status,
    currentWave: r.current_wave,
    waves: r.waves,
    policy: r.policy,
    waveCompletedAt: iso(r.wave_completed_at),
    blocked: r.blocked,
    maxUnavailableObserved: r.max_unavailable_observed,
    haltedReason: r.halted_reason,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    finishedAt: iso(r.finished_at),
    hosts: hosts.map((h) => ({
      hostId: h.host_id,
      wave: h.wave,
      status: h.status,
      fromVersion: h.from_version,
      activatedAt: iso(h.activated_at),
      healthyStreak: h.healthy_streak,
      unhealthyStreak: h.unhealthy_streak,
      reason: h.reason,
      lastProbe: h.last_probe,
      updatedAt: iso(h.updated_at),
    })),
  }
}

export interface ExperimentRow {
  id: string
  name: string
  kind: string
  params: Record<string, unknown>
  trials: unknown[]
  status: string
  current_trial: number
  results: unknown[]
  error: string | null
  created_by: string | null
  created_at: Date
  completed_at: Date | null
}

export function experimentDto(e: ExperimentRow) {
  return {
    id: e.id,
    name: e.name,
    kind: e.kind,
    params: e.params,
    trials: e.trials,
    status: e.status,
    currentTrial: e.current_trial,
    results: e.results,
    error: e.error,
    createdBy: e.created_by,
    createdAt: iso(e.created_at),
    completedAt: iso(e.completed_at),
  }
}
