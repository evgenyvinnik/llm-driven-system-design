/**
 * The origin proxy: the slow, occasionally broken origin that the cache sits
 * in front of. It serves MinIO objects with an injected time to first byte and
 * a per-stream bandwidth cap, answers conditional requests (If-None-Match →
 * 304), publishes block manifests, and applies armed-count chaos switches.
 *
 * It only trusts the cache fleet: every request needs the internal token, so a
 * user can't bypass the cache's ACL check by asking the origin directly.
 * @module origin/app
 */
import express, { type Request, type Response } from 'express'
import type { Readable } from 'node:stream'
import { z } from 'zod'
import { waitDrain } from '../shared/drain.js'
import { requireInternal } from '../shared/internal-auth.js'
import { errorHandler, HttpError, wrap } from '../shared/errors.js'
import { describeError, logger } from '../shared/logger.js'
import { getManifest, getRange, listObjects, mutateObject, putWithManifest, statObject, type ObjectInfo } from './blobstore.js'
import { CHAOS_NAMES, ChaosState, type ChaosName } from './chaos.js'

export interface OriginLogEntry {
  ts: number
  method: string
  path: string
  status: number
  bytes: number
  chaos: ChaosName | null
  durationMs: number
}

export class OriginStats {
  requests = 0
  bodyFetches = 0
  notModified = 0
  bytesSent = 0
  injected: Record<string, number> = {}
  fetchesByPath = new Map<string, number>()
  log: OriginLogEntry[] = []
  since = Date.now()

  record(entry: OriginLogEntry): void {
    this.log.push(entry)
    if (this.log.length > 1000) this.log.splice(0, this.log.length - 1000)
    if (entry.chaos) this.injected[entry.chaos] = (this.injected[entry.chaos] ?? 0) + 1
  }

  reset(): void {
    this.requests = this.bodyFetches = this.notModified = this.bytesSent = 0
    this.injected = {}
    this.fetchesByPath.clear()
    this.log = []
    this.since = Date.now()
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function stripEtag(v: string): string {
  return v.trim().replace(/^W\//, '').replace(/^"|"$/g, '')
}

/** Writes `stream` to `res` at most `bps` bytes per second, honouring backpressure. Resolves with bytes written. */
async function pipeThrottled(stream: Readable, res: Response, bps: number, limit: number): Promise<number> {
  const started = Date.now()
  let sent = 0
  for await (const raw of stream) {
    if (res.destroyed) {
      stream.destroy()
      break
    }
    let chunk = raw as Buffer
    if (sent + chunk.length > limit) chunk = chunk.subarray(0, limit - sent)
    if (bps > 0) {
      const due = started + ((sent + chunk.length) / bps) * 1000
      const wait = due - Date.now()
      if (wait > 0) await sleep(wait)
    }
    if (!res.write(chunk)) await waitDrain(res)
    sent += chunk.length
    if (sent >= limit) {
      stream.destroy()
      break
    }
  }
  return sent
}

export function createOriginApp(chaos: ChaosState, stats = new OriginStats()) {
  const app = express()
  app.disable('x-powered-by')

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'origin' }))
  app.use(requireInternal)

  async function serveObject(req: Request, res: Response): Promise<void> {
    const key = decodeURIComponent((req.params as Record<string, string>)[0] ?? '')
    const started = Date.now()
    let chaosFired: ChaosName | null = null
    let bytes = 0
    let dropped = false
    stats.requests++
    res.on('close', () =>
      stats.record({ ts: started, method: req.method, path: key, status: dropped ? 0 : res.statusCode, bytes, chaos: chaosFired, durationMs: Date.now() - started }),
    )

    if (chaos.take('outage', key)) {
      chaosFired = 'outage'
      dropped = true
      req.socket.destroy()
      return
    }
    const info = await statObject(key)
    if (!info) throw new HttpError(404, 'NOT_FOUND', `no object ${key}`)
    await sleep(chaos.latencyMs)
    const inm = req.headers['if-none-match']
    if (inm && inm.split(',').map(stripEtag).includes(info.etag)) {
      stats.notModified++
      res.status(304).setHeader('ETag', `"${info.etag}"`)
      res.end()
      return
    }
    if (req.method === 'GET' && chaos.take('error500', key)) {
      chaosFired = 'error500'
      throw new HttpError(500, 'INJECTED', 'injected origin error')
    }
    const wrongLength = req.method === 'GET' && chaos.take('wrongLength', key)
    const truncate = !wrongLength && req.method === 'GET' && chaos.take('truncate', key)
    const etagChange = !wrongLength && !truncate && req.method === 'GET' && chaos.take('etagChange', key)
    chaosFired = wrongLength ? 'wrongLength' : truncate ? 'truncate' : etagChange ? 'etagChange' : null
    const declared = wrongLength ? Math.max(0, info.size - 1024) : info.size
    res.status(200)
    res.setHeader('ETag', `"${info.etag}"`)
    res.setHeader('Content-Length', String(declared))
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Last-Modified', new Date(info.lastModified).toUTCString())
    res.setHeader('X-Object-Version', String(info.version))
    if (info.sha256) res.setHeader('X-Content-Sha256', info.sha256)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    stats.bodyFetches++
    stats.fetchesByPath.set(key, (stats.fetchesByPath.get(key) ?? 0) + 1)
    res.flushHeaders()
    const half = Math.floor(info.size / 2)
    try {
      if (info.size === 0) {
        res.end()
        return
      }
      if (truncate) {
        bytes += await pipeThrottled(await getRange(key, 0, Math.max(1, half)), res, chaos.bandwidthBps, Math.max(1, half))
        res.destroy()
        return
      }
      if (etagChange) {
        bytes += await pipeThrottled(await getRange(key, 0, half), res, chaos.bandwidthBps, half)
        await mutateObject(key)
        bytes += await pipeThrottled(await getRange(key, half, info.size - half), res, chaos.bandwidthBps, info.size - half)
      } else {
        bytes += await pipeThrottled(await getRange(key, 0, declared), res, chaos.bandwidthBps, declared)
      }
      stats.bytesSent += bytes
      res.end()
    } catch (err) {
      logger.warn({ key, err: describeError(err) }, 'origin stream failed')
      res.destroy()
    }
  }

  app.head('/objects/*', wrap(serveObject))
  app.get('/objects/*', wrap(serveObject))

  app.get(
    '/manifests/:sha',
    wrap(async (req, res) => {
      if (chaos.peek('outage', req.params.sha)) {
        req.socket.destroy()
        return
      }
      const manifest = await getManifest(req.params.sha)
      if (!manifest) throw new HttpError(404, 'NOT_FOUND', 'no manifest')
      res.json(manifest)
    }),
  )

  app.get(
    '/list',
    wrap(async (req, res) => {
      const prefix = typeof req.query.prefix === 'string' ? req.query.prefix : ''
      const objects: ObjectInfo[] = await listObjects(prefix)
      res.json({ objects })
    }),
  )

  app.get(
    '/stat/*',
    wrap(async (req, res) => {
      const info = await statObject((req.params as Record<string, string>)[0] ?? '')
      if (!info) throw new HttpError(404, 'NOT_FOUND', 'no object')
      res.json(info)
    }),
  )

  app.put(
    '/objects/*',
    express.raw({ type: '*/*', limit: '128mb' }),
    wrap(async (req, res) => {
      const key = (req.params as Record<string, string>)[0] ?? ''
      const existing = await statObject(key)
      const out = await putWithManifest(key, req.body as Buffer, (existing?.version ?? 0) + 1)
      res.status(201).json({ key, etag: out.etag, sha256: out.manifest.sha256 })
    }),
  )

  app.post(
    '/mutate',
    express.json(),
    wrap(async (req, res) => {
      const { key } = z.object({ key: z.string().min(1) }).parse(req.body)
      const out = await mutateObject(key)
      res.json({ key, ...out })
    }),
  )

  app.get('/chaos', (_req, res) => res.json(chaos.snapshot()))
  app.post(
    '/chaos',
    express.json(),
    wrap(async (req, res) => {
      const body = z
        .object({
          arm: z.object({ name: z.enum(CHAOS_NAMES), count: z.number().int().min(0).max(1_000_000), pathFilter: z.string().max(200).nullish() }).optional(),
          disarmAll: z.boolean().optional(),
          latencyMs: z.number().int().min(0).max(30_000).optional(),
          bandwidthBps: z.number().int().min(0).optional(),
        })
        .parse(req.body)
      if (body.disarmAll) chaos.disarmAll()
      if (body.arm) chaos.arm(body.arm.name, body.arm.count, body.arm.pathFilter ?? null)
      if (body.latencyMs !== undefined) chaos.latencyMs = body.latencyMs
      if (body.bandwidthBps !== undefined) chaos.bandwidthBps = body.bandwidthBps
      res.json(chaos.snapshot())
    }),
  )

  app.get('/stats', (req, res) => {
    const limit = Math.min(500, Number(req.query.limit ?? 50))
    res.json({
      since: stats.since,
      requests: stats.requests,
      bodyFetches: stats.bodyFetches,
      notModified: stats.notModified,
      bytesSent: stats.bytesSent,
      injected: stats.injected,
      fetchesByPath: Object.fromEntries(stats.fetchesByPath),
      recent: stats.log.slice(-limit).reverse(),
    })
  })
  app.post('/stats/reset', (_req, res) => {
    stats.reset()
    res.json({ ok: true })
  })

  app.use(errorHandler)
  return app
}
