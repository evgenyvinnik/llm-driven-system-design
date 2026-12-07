/**
 * A host's HTTP surface: chunks for peers, status for the tracker's view and
 * the e2e checks, stage/activate for the rollout controller, and admin knobs
 * for the chaos panel (cap, serving load, corrupt chunks). Everything but
 * /health and /metrics needs the fleet token.
 * @module host/app
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { ActivationError } from '../domain/activation.js'
import { requireFleetToken } from '../shared/auth.js'
import { MiB } from '../shared/config.js'
import { asyncHandler, errorHandler, HttpError } from '../shared/errors.js'
import { httpMetrics, metricsHandler } from '../shared/metrics.js'
import { HttpStatusError, type HostRuntime } from './runtime.js'

const versionBody = z.object({ version: z.string().min(1).max(64) })
const activateBody = z.object({ version: z.string().min(1).max(64).nullable() })
const capBody = z.object({ mibps: z.number().min(0.05).max(64), slowed: z.boolean().optional() })
const servingBody = z.object({ mibps: z.number().min(0).max(64) })
const corruptBody = z.object({ mode: z.enum(['disk', 'transit']), version: z.string().optional(), count: z.number().int().min(1).max(64).default(1), chunks: z.array(z.number().int().nonnegative()).max(64).optional() })

export function createHostApp(host: HostRuntime) {
  const app = express()
  app.disable('x-powered-by')
  app.use(httpMetrics)
  app.use(express.json({ limit: '256kb' }))

  app.get('/health', (_req, res) => res.json(host.health()))
  app.get('/metrics', metricsHandler)
  app.use('/v1', requireFleetToken)

  app.get(
    '/v1/chunks/:version/:index',
    asyncHandler(async (req, res) => {
      const index = Number.parseInt(req.params.index, 10)
      const data = await host.serveChunk(req.params.version, index, {
        rack: req.get('x-requester-rack') ?? null,
        distributionId: req.get('x-distribution-id') ?? null,
      })
      res.type('application/octet-stream').send(data)
    }),
  )

  app.get('/v1/status', (_req, res) => {
    const s = host.state
    res.json({
      hostId: host.id,
      rack: host.rack,
      current: s.current,
      previous: s.previous,
      capMiBps: host.capMiBps,
      slowed: host.slowed,
      corruptTransitPending: host.corruptTransit,
      startedAt: host.startedAt,
      downloading: [...host.downloads.keys()],
      versions: Object.values(s.versions).map((v) => ({
        version: v.version,
        state: v.state,
        distributionId: v.distributionId,
        chunkCount: v.chunkCount,
        rootHash: v.manifest?.manifest.rootHash ?? null,
        have: host.bitmaps.get(v.version)?.toBase64() ?? '',
        haveCount: host.bitmaps.get(v.version)?.count() ?? 0,
        rejectedReason: v.rejectedReason ?? null,
      })),
      rejectedDistributions: s.rejectedDistributions,
      counters: Object.values(s.counters),
      health: host.health(),
    })
  })

  app.post(
    '/v1/stage',
    asyncHandler(async (req, res) => {
      const { version } = versionBody.parse(req.body)
      res.json({ version, state: await host.stage(version) })
    }),
  )

  app.post('/v1/activate', (req, res) => {
    const { version } = activateBody.parse(req.body)
    res.status(202).json(host.activate(version))
  })

  app.post('/v1/purge', (req, res) => {
    const { version } = versionBody.parse(req.body)
    if (!host.purge(version)) throw new HttpError(409, 'IN_USE', `${version} is the current or previous version`)
    res.json({ purged: version })
  })

  app.post('/v1/admin/cap', (req, res) => {
    const { mibps, slowed } = capBody.parse(req.body)
    host.setCap(mibps, slowed ?? false)
    host.queueEvent(slowed ? 'chaos_slowed' : 'cap_changed', { capMiBps: mibps })
    res.json({ capMiBps: host.capMiBps, slowed: host.slowed })
  })

  app.post('/v1/admin/serving', (req, res) => {
    const { mibps } = servingBody.parse(req.body)
    host.serving.demandBaseBps = mibps * MiB
    res.json({ servingMiBps: mibps })
  })

  app.post('/v1/admin/corrupt', (req, res) => {
    const { mode, version, count, chunks } = corruptBody.parse(req.body)
    if (mode === 'transit') {
      host.corruptTransit += count
      host.queueEvent('chaos_corrupt_armed', { mode, count })
      res.json({ mode, pending: host.corruptTransit })
      return
    }
    const s = host.state
    const target =
      version ??
      Object.values(s.versions)
        .filter((v) => host.bitmaps.get(v.version)?.count())
        .sort((a, b) => b.touchedAt - a.touchedAt)[0]?.version
    const bitmap = target ? host.bitmaps.get(target) : undefined
    if (!target || !bitmap || bitmap.count() === 0) throw new HttpError(409, 'NOTHING_TO_CORRUPT', 'this host holds no chunks yet')
    const have = bitmap.indices()
    const chosen = chunks
      ? chunks.filter((c) => bitmap.has(c))
      : have.filter((_, i) => i % Math.max(1, Math.floor(have.length / count)) === 0).slice(0, count)
    for (const c of chosen) host.store.corruptChunkOnDisk(target, c)
    host.queueEvent('chaos_corrupt_on_disk', { version: target, chunks: chosen })
    res.json({ mode, version: target, chunks: chosen })
  })

  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err instanceof ActivationError) {
      res.status(409).json({ error: { code: err.code, message: err.message } })
      return
    }
    if (err instanceof HttpStatusError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message } })
      return
    }
    errorHandler(err, req, res, next)
  })
  return app
}
