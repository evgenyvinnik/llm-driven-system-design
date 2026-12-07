/**
 * Releases: create one (the origin builds and signs it) and read its signed
 * manifest, re-verified here against the pinned key so the page shows the same
 * verdict a host would reach.
 */
import { Router } from 'express'
import { z } from 'zod'
import { ensureRelease, getRelease, type ReleaseRow } from '../../control/releases.js'
import { privateKeyFromSeed, publicKeyBase64, publicKeyFromBase64, verifySignedManifest } from '../../domain/manifest.js'
import { requireActor, requireAuth } from '../../shared/auth.js'
import { config, MiB } from '../../shared/config.js'
import { pool } from '../../shared/db.js'
import { asyncHandler, notFound } from '../../shared/errors.js'
import { releaseDto } from '../dto.js'

export const releasesRouter = Router()
releasesRouter.use(requireAuth)

const pinned = config.signing.publicKey || publicKeyBase64(privateKeyFromSeed(config.signing.seedHex))
const trusted = { [config.signing.keyId]: publicKeyFromBase64(pinned) }

const createSchema = z
  .object({
    version: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/, 'letters, digits, dot, dash and underscore only'),
    sizeMiB: z.number().int().min(1).max(256).default(config.release.defaultSizeMiB),
    chunkKiB: z.number().int().refine((v) => [256, 512, 1024, 2048, 4096].includes(v), 'chunk size must be 256, 512, 1024, 2048 or 4096 KiB').default(config.release.defaultChunkKiB),
    notes: z.string().max(500).optional(),
    healthFaultRate: z.number().min(0).max(1).nullable().optional(),
  })
  .strict()

releasesRouter.get(
  '/',
  asyncHandler(async (_req, res) => {
    const { rows } = await pool.query<ReleaseRow & { distributions: string; active_hosts: string }>(
      `SELECT r.*, (SELECT count(*) FROM distributions d WHERE d.release_id = r.id) AS distributions,
              (SELECT count(*) FROM hosts h WHERE h.current_version = r.version) AS active_hosts
         FROM releases r WHERE r.kind = 'release' ORDER BY r.created_at DESC`,
    )
    res.json({ releases: rows.map((r) => ({ ...releaseDto(r), distributions: Number(r.distributions), activeHosts: Number(r.active_hosts) })) })
  }),
)

releasesRouter.post(
  '/',
  requireActor,
  asyncHandler(async (req, res) => {
    const b = createSchema.parse(req.body)
    const { release, created } = await ensureRelease(
      { version: b.version, fileSize: b.sizeMiB * MiB, chunkSize: b.chunkKiB * 1024, kind: 'release', notes: b.notes, healthFaultRate: b.healthFaultRate ?? null },
      req.user!.id,
    )
    res.status(created ? 201 : 200).json({ release: releaseDto(release), created })
  }),
)

releasesRouter.get(
  '/:version',
  asyncHandler(async (req, res) => {
    const r = await getRelease(req.params.version)
    if (!r) throw notFound('Release')
    const envelope = { manifest: r.manifest, keyId: r.key_id, signature: r.signature }
    const verdict = verifySignedManifest(envelope, trusted)
    const { rows: dists } = await pool.query<{ id: string; strategy: string; status: string; started_at: Date; kind: string }>(
      'SELECT id, strategy, status, started_at, kind FROM distributions WHERE release_id = $1 ORDER BY started_at DESC',
      [r.id],
    )
    const { rows: states } = await pool.query<{ state: string; n: string }>('SELECT state, count(*) AS n FROM host_versions WHERE version = $1 GROUP BY state', [r.version])
    res.json({
      release: releaseDto(r),
      envelope: { keyId: r.key_id, signature: r.signature, manifest: r.manifest },
      verification: { ok: verdict.ok, reason: verdict.ok ? null : verdict.reason, publicKey: pinned },
      distributions: dists.map((d) => ({ id: d.id, strategy: d.strategy, status: d.status, kind: d.kind, startedAt: d.started_at.toISOString() })),
      hostStates: Object.fromEntries(states.map((s) => [s.state, Number(s.n)])),
    })
  }),
)
