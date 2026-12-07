/**
 * The tracker's PostgreSQL side: load the registry, distributions and strikes;
 * write the host registry, host_versions, batched transfers and strikes.
 * Transfers are buffered and flushed once a second; they're the per-chunk
 * record (host, chunk, source peer) the experiments and e2e checks read.
 * @module tracker/persist
 */
import type { SignedManifest } from '../domain/manifest.js'
import { pool } from '../shared/db.js'
import { logger } from '../shared/logger.js'
import type { SeedingName, StrategyName } from '../strategies/index.js'
import type { HostEntry, Swarm } from './swarm.js'

export interface TransferRow {
  id: string
  distributionId: string
  hostId: string
  chunk: number
  source: string
  sourceRack: string
  destRack: string
  bytes: number
  outcome: string
  reason?: string
  startedAt: number
  finishedAt: number
}

const transferBuffer: TransferRow[] = []
const TYPES = ['text', 'text', 'text', 'int', 'text', 'text', 'text', 'int', 'text', 'text', 'timestamptz', 'timestamptz']

export function bufferTransfer(row: TransferRow): void {
  transferBuffer.push(row)
}

export async function flushTransfers(): Promise<void> {
  if (transferBuffer.length === 0) return
  const rows = transferBuffer.splice(0, 500)
  const values: unknown[] = []
  const tuples = rows.map((r, i) => {
    values.push(r.id, r.distributionId, r.hostId, r.chunk, r.source, r.sourceRack, r.destRack, r.bytes, r.outcome, r.reason ?? null, new Date(r.startedAt), new Date(r.finishedAt))
    const b = i * 12
    // VALUES parameters are untyped text unless cast; the casts match the column types.
    return `(${TYPES.map((t, k) => `$${b + k + 1}::${t}`).join(',')})`
  })
  try {
    await pool.query(
      `INSERT INTO transfers (id, distribution_id, host_id, chunk_index, source, source_rack, dest_rack, bytes, outcome, reason, started_at, finished_at)
       SELECT v.* FROM (VALUES ${tuples.join(',')}) AS v(id, distribution_id, host_id, chunk_index, source, source_rack, dest_rack, bytes, outcome, reason, started_at, finished_at)
       WHERE EXISTS (SELECT 1 FROM distributions d WHERE d.id = v.distribution_id)
       ON CONFLICT (id) DO NOTHING`,
      values,
    )
  } catch (err) {
    logger.warn({ err: (err as Error).message, rows: rows.length }, 'transfer flush failed; keeping rows')
    transferBuffer.unshift(...rows)
    if (transferBuffer.length > 20_000) transferBuffer.length = 20_000
  }
}

export async function loadRegistry(swarm: Swarm): Promise<void> {
  const { rows } = await pool.query<{ id: string; rack: string }>('SELECT id, rack FROM hosts ORDER BY id')
  for (const r of rows) swarm.registry.set(r.id, { rack: r.rack })
}

interface DistRow {
  id: string
  version: string
  kind: 'release' | 'experiment'
  strategy: StrategyName
  seeding: SeedingName
  seeds: string[]
  status: string
  started_at: Date
  completed_at: Date | null
  chunk_count: number
  chunk_size: number
  file_size: string
  manifest: SignedManifest['manifest']
  key_id: string
  signature: string
  manifest_override: SignedManifest | null
  params: Record<string, unknown>
  experiment_id: string | null
}

/**
 * Running distributions, plus the most recent completed release
 * distribution (so a host that was down catches up when it returns).
 */
export async function loadDistributions(swarm: Swarm): Promise<string[]> {
  const { rows } = await pool.query<DistRow>(
    `SELECT d.id, d.version, d.kind, d.strategy, d.seeding, d.seeds, d.status, d.started_at, d.completed_at,
            r.chunk_count, r.chunk_size, r.file_size, r.manifest, r.key_id, r.signature, d.manifest_override, d.params, d.experiment_id
       FROM distributions d JOIN releases r ON r.id = d.release_id
      WHERE d.status = 'running'
         OR d.id IN (SELECT id FROM distributions WHERE kind = 'release' AND status = 'completed' AND manifest_override IS NULL
                      ORDER BY completed_at DESC LIMIT 1)`,
  )
  const seen = new Set<string>()
  const added: string[] = []
  for (const r of rows) {
    seen.add(r.id)
    const existing = swarm.dists.get(r.id)
    if (existing) {
      existing.status = r.status
      existing.completedAt = r.completed_at?.getTime() ?? null
      continue
    }
    const { rows: strikes } = await pool.query<{ source: string; reporter: string; chunk_index: number }>(
      'SELECT source, reporter, chunk_index FROM peer_strikes WHERE distribution_id = $1',
      [r.id],
    )
    swarm.addDistribution({
      id: r.id,
      version: r.version,
      kind: r.kind,
      strategy: r.strategy,
      seeding: r.seeding,
      seeds: r.seeds,
      status: r.status,
      startedAt: r.started_at.getTime(),
      completedAt: r.completed_at?.getTime() ?? null,
      chunkCount: r.chunk_count,
      chunkSize: r.chunk_size,
      fileSize: Number(r.file_size),
      envelope: r.manifest_override ?? { manifest: r.manifest, keyId: r.key_id, signature: r.signature },
      params: r.params,
      experimentId: r.experiment_id,
      strikes: strikes.map((s) => ({ source: s.source, reporter: s.reporter, chunk: s.chunk_index })),
    })
    added.push(r.id)
  }
  for (const id of swarm.dists.keys()) {
    if (!seen.has(id)) {
      const d = swarm.dists.get(id)!
      // Keep a just-finished distribution briefly so its final live view gets published.
      if (d.status === 'running') d.status = 'completed'
      if (!d.completedAt) d.completedAt = Date.now()
      if (Date.now() - d.completedAt > 30_000) swarm.dists.delete(id)
    }
  }
  return added
}

const lastHostWrite = new Map<string, { at: number; key: string }>()
const lastVersionWrite = new Map<string, string>()

export async function persistHost(entry: HostEntry, live: boolean, force = false): Promise<void> {
  const key = `${live}:${entry.current}:${entry.previous}:${entry.url}:${entry.capMiBps}`
  const last = lastHostWrite.get(entry.id)
  if (!force && last && last.key === key && Date.now() - last.at < 5000) return
  lastHostWrite.set(entry.id, { at: Date.now(), key })
  await pool.query(
    `INSERT INTO hosts (id, rack, url, status, current_version, previous_version, cap_mibps, last_seen_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8 / 1000.0), now())
     ON CONFLICT (id) DO UPDATE SET rack = EXCLUDED.rack, url = EXCLUDED.url, status = EXCLUDED.status,
       current_version = EXCLUDED.current_version, previous_version = EXCLUDED.previous_version,
       cap_mibps = EXCLUDED.cap_mibps, last_seen_at = EXCLUDED.last_seen_at, updated_at = now()`,
    [entry.id, entry.rack, entry.url, live ? 'live' : 'lost', entry.current, entry.previous, entry.capMiBps, entry.lastSeen],
  )
  const versionSet = [...entry.versions.keys()].sort().join(',')
  if (lastVersionWrite.get(`${entry.id}:*`) !== versionSet) {
    lastVersionWrite.set(`${entry.id}:*`, versionSet)
    await pool.query('DELETE FROM host_versions WHERE host_id = $1 AND NOT (version = ANY($2::text[]))', [entry.id, [...entry.versions.keys()]])
  }
  for (const [version, v] of entry.versions) {
    const vkey = `${v.state}:${v.have.count()}`
    const mapKey = `${entry.id}:${version}`
    if (lastVersionWrite.get(mapKey) === vkey) continue
    lastVersionWrite.set(mapKey, vkey)
    await pool.query(
      `INSERT INTO host_versions (host_id, version, state, chunks_have, chunk_count, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (host_id, version) DO UPDATE SET state = EXCLUDED.state, chunks_have = EXCLUDED.chunks_have,
         chunk_count = EXCLUDED.chunk_count, updated_at = now()`,
      [entry.id, version, v.state, v.have.count(), v.chunkCount],
    )
  }
}

export async function markHostLost(id: string): Promise<void> {
  lastHostWrite.delete(id)
  await pool.query(`UPDATE hosts SET status = 'lost', updated_at = now() WHERE id = $1`, [id])
}

export async function persistStrike(distributionId: string, source: string, reporter: string, chunk: number, reason: string): Promise<void> {
  await pool.query(
    `INSERT INTO peer_strikes (distribution_id, source, reporter, chunk_index, reason) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT DO NOTHING`,
    [distributionId, source, reporter, chunk, reason],
  )
}
