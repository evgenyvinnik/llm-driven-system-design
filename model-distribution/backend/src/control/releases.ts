/**
 * Releases and distributions: the control-plane writes shared by the API and
 * the controller (which creates experiment trials).
 *
 * A release is created by the origin (it builds and signs the payload) and
 * recorded here; the version string is the idempotency key. A distribution is
 * one push of a release to the fleet with a chosen strategy and seeding; one
 * runs at a time so measurements don't share links, and a retried create with
 * the same Idempotency-Key returns the first one.
 * @module control/releases
 */
import type { SignedManifest } from '../domain/manifest.js'
import { forgeManifest } from '../domain/manifest.js'
import { getLinkRateBps } from '../shared/cache.js'
import { config, MiB } from '../shared/config.js'
import { pool } from '../shared/db.js'
import { HttpError } from '../shared/errors.js'
import { recordEvent } from '../shared/events.js'
import { FleetCallError } from '../shared/http.js'
import { newId } from '../shared/ids.js'
import { chooseSeeds, type SeedingName, type StrategyName } from '../strategies/index.js'
import { origin, originState, readFleet, registry } from './fleet.js'

export interface ReleaseRow {
  id: string
  version: string
  kind: 'release' | 'experiment'
  artifact: string
  file_size: string
  chunk_size: number
  chunk_count: number
  root_hash: string
  manifest: SignedManifest['manifest']
  key_id: string
  signature: string
  health_fault_rate: number | null
  notes: string | null
  created_by: string | null
  created_at: Date
}

export interface ReleaseInput {
  version: string
  fileSize: number
  chunkSize: number
  kind: 'release' | 'experiment'
  notes?: string
  healthFaultRate?: number | null
}

function buildBody(r: ReleaseInput) {
  return {
    version: r.version,
    fileSize: r.fileSize,
    chunkSize: r.chunkSize,
    metadata: { kind: r.kind, notes: r.notes, healthFault: r.healthFaultRate ? { errorRate: r.healthFaultRate } : null },
  }
}

async function buildAtOrigin(r: ReleaseInput): Promise<SignedManifest> {
  try {
    return await origin<SignedManifest>('/v1/releases', buildBody(r), 60_000)
  } catch (err) {
    if (err instanceof FleetCallError && err.status === 409) throw new HttpError(409, 'VERSION_EXISTS', err.message)
    if (err instanceof FleetCallError && err.status === 0) throw new HttpError(503, 'ORIGIN_UNREACHABLE', 'the release service is not reachable')
    throw err
  }
}

export async function getRelease(version: string): Promise<ReleaseRow | null> {
  const { rows } = await pool.query<ReleaseRow>('SELECT * FROM releases WHERE version = $1', [version])
  return rows[0] ?? null
}

/** Creates (or returns) a release. Same version + same parameters is a no-op; different parameters is a conflict. */
export async function ensureRelease(input: ReleaseInput, userId: string | null): Promise<{ release: ReleaseRow; created: boolean }> {
  const existing = await getRelease(input.version)
  if (existing) {
    const same = Number(existing.file_size) === input.fileSize && existing.chunk_size === input.chunkSize && (existing.health_fault_rate ?? 0) === (input.healthFaultRate ?? 0)
    if (!same) throw new HttpError(409, 'VERSION_EXISTS', `version ${input.version} already exists with different parameters`)
    return { release: existing, created: false }
  }
  const env = await buildAtOrigin(input)
  const m = env.manifest
  const { rows } = await pool.query<ReleaseRow>(
    `INSERT INTO releases (id, version, kind, artifact, file_size, chunk_size, chunk_count, root_hash, manifest, key_id, signature, health_fault_rate, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     ON CONFLICT (version) DO NOTHING RETURNING *`,
    [newId('rel'), m.version, input.kind, m.artifact, m.fileSize, m.chunkSize, m.chunkCount, m.rootHash, JSON.stringify(m), env.keyId, env.signature, input.healthFaultRate ?? null, input.notes ?? null, userId],
  )
  if (rows[0]) {
    void recordEvent('release_created', 'api', {}, { version: m.version, chunks: m.chunkCount, fileSize: m.fileSize, healthFault: input.healthFaultRate ?? null })
    return { release: rows[0], created: true }
  }
  return { release: (await getRelease(input.version))!, created: false }
}

export interface DistributionInput {
  version: string
  strategy: StrategyName
  seeding: SeedingName
  seedCount: number
  kind?: 'release' | 'experiment'
  experimentId?: string | null
  trialIndex?: number | null
  tamperManifest?: boolean
  idempotencyKey?: string | null
}

export async function createDistribution(input: DistributionInput, userId: string | null): Promise<{ id: string; created: boolean }> {
  if (input.idempotencyKey) {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM distributions WHERE idempotency_key = $1', [input.idempotencyKey])
    if (rows[0]) return { id: rows[0].id, created: false }
  }
  const release = await getRelease(input.version)
  if (!release) throw new HttpError(404, 'NOT_FOUND', `no release ${input.version}`)
  const { rows: running } = await pool.query<{ id: string; version: string }>("SELECT id, version FROM distributions WHERE status = 'running' LIMIT 1")
  if (running[0]) throw new HttpError(409, 'DISTRIBUTION_RUNNING', `distribution ${running[0].id} (${running[0].version}) is still running`, { runningId: running[0].id })

  // The payload may have been aged out at the origin; rebuilding is deterministic, so the chunk hashes match.
  await buildAtOrigin({
    version: release.version,
    fileSize: Number(release.file_size),
    chunkSize: release.chunk_size,
    kind: release.kind,
    notes: release.notes ?? undefined,
    healthFaultRate: release.health_fault_rate,
  })
  const hosts = await registry()
  const fleet = await readFleet()
  const liveIds = new Set(fleet?.hosts.filter((h) => h.live).map((h) => h.id) ?? hosts.map((h) => h.id))
  const caps = (fleet?.hosts ?? []).filter((h) => h.live && h.capMiBps).map((h) => h.capMiBps as number).sort((a, b) => a - b)
  const o = await originState()
  const params = {
    fileSize: Number(release.file_size),
    chunkSize: release.chunk_size,
    chunkCount: release.chunk_count,
    hosts: liveIds.size,
    originMiBps: o.rateMiBps,
    hostCapMiBps: caps.length > 0 ? caps[Math.floor(caps.length / 2)] : config.net.hostCapMiBps,
    minHostCapMiBps: caps[0] ?? config.net.hostCapMiBps,
    rackLinkMiBps: (await getLinkRateBps(config.net.rackLinkMiBps)) / MiB,
    racks: new Set(hosts.map((h) => h.rack)).size,
  }
  const seeds = input.seeding === 'few-fast' ? chooseSeeds(hosts.filter((h) => liveIds.has(h.id)), input.seedCount) : []
  const envelope: SignedManifest = { manifest: release.manifest, keyId: release.key_id, signature: release.signature }
  const id = newId('dist')
  try {
    await pool.query(
      `INSERT INTO distributions (id, release_id, version, kind, strategy, seeding, seeds, params, manifest_override, experiment_id, trial_index, idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        release.id,
        release.version,
        input.kind ?? release.kind,
        input.strategy,
        input.seeding,
        seeds,
        JSON.stringify(params),
        input.tamperManifest ? JSON.stringify(forgeManifest(envelope)) : null,
        input.experimentId ?? null,
        input.trialIndex ?? null,
        input.idempotencyKey ?? null,
        userId,
      ],
    )
  } catch (err) {
    if ((err as { code?: string }).code === '23505' && input.idempotencyKey) {
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM distributions WHERE idempotency_key = $1', [input.idempotencyKey])
      if (rows[0]) return { id: rows[0].id, created: false }
    }
    if ((err as { code?: string }).code === '23505') throw new HttpError(409, 'DISTRIBUTION_RUNNING', 'another distribution started at the same moment')
    throw err
  }
  void recordEvent('distribution_started', 'api', { distributionId: id }, { version: release.version, strategy: input.strategy, seeding: input.seeding, seeds, forged: !!input.tamperManifest })
  return { id, created: true }
}
