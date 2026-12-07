/**
 * Admin and policy routes.
 *   GET    /namespaces                         policies and grants (members: only theirs, no grants)
 *   PATCH  /admin/namespaces/:name             max-age, stale-if-error
 *   POST   /admin/namespaces/:name/grants      { principalType, principal }
 *   DELETE /admin/namespaces/:name/grants/:id  revoke (nodes reload within ACL_POLL_MS)
 *   POST   /admin/entries/:node/:id/pin        { pinned }
 *   POST   /admin/entries/:node/:id/evict
 *   GET    /admin/chaos, POST /admin/chaos     origin switches, latency, bandwidth
 *   POST   /admin/origin/mutate                { path, ns }: publish a new version
 *   POST   /admin/stats/reset                  new counter epoch on every node + origin
 *   GET    /admin/audit
 *   POST   /sim/run                            trace-driven policy comparison
 * @module api/routes/admin
 */
import { Router } from 'express'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { HttpError, wrap } from '../../shared/errors.js'
import { fetchJson, UpstreamError } from '../../shared/http-json.js'
import { internalHeaders } from '../../shared/internal-auth.js'
import { runSimulation } from '../../sim/simulator.js'
import { requireAdmin, requireAuth } from '../auth.js'
import { addGrant, audit, listNamespaces, readableNamespaces, recentAudit, revokeGrant, updatePolicy } from '../services/acl-admin.js'
import { nodeStats, nodeUrl, originStats } from '../services/fleet.js'
import type { RingRouter } from '../services/router.js'

const H = internalHeaders()

function upstream(err: unknown): never {
  if (err instanceof UpstreamError) throw new HttpError(err.status === 404 ? 404 : 502, 'UPSTREAM', err.message)
  throw err
}

export function adminRoutes(redis: Redis, router: RingRouter) {
  const r = Router()

  r.get(
    '/namespaces',
    requireAuth,
    wrap(async (req, res) => {
      const all = await listNamespaces()
      if (req.user!.role === 'admin') {
        const nodes = await nodeStats(router)
        res.json({ ...all, nodeAclVersions: nodes.map((n) => ({ node: n.id, alive: n.alive, version: n.stats?.acl?.version ?? null, loadedAt: n.stats?.acl?.loadedAt ?? null })) })
        return
      }
      const mine = new Set(await readableNamespaces(req.user!))
      res.json({ version: all.version, namespaces: all.namespaces.filter((n) => mine.has(n.name)).map((n) => ({ ...n, grants: [] })), nodeAclVersions: [] })
    }),
  )
  r.patch(
    '/admin/namespaces/:name',
    requireAdmin,
    wrap(async (req, res) => {
      const body = z.object({ maxAgeSeconds: z.number().int().min(0).max(86_400).optional(), staleIfErrorSeconds: z.number().int().min(0).max(604_800).optional() }).parse(req.body)
      const { version } = await updatePolicy(redis, req.user!.username, req.params.name, body)
      res.json({ ok: true, aclVersion: version })
    }),
  )
  r.post(
    '/admin/namespaces/:name/grants',
    requireAdmin,
    wrap(async (req, res) => {
      const body = z.object({ principalType: z.enum(['user', 'tenant']), principal: z.string().min(1).max(64) }).parse(req.body)
      const { version } = await addGrant(redis, req.user!.username, req.params.name, body.principalType, body.principal)
      res.status(201).json({ ok: true, aclVersion: version })
    }),
  )
  r.delete(
    '/admin/namespaces/:name/grants/:id',
    requireAdmin,
    wrap(async (req, res) => {
      const { version, result } = await revokeGrant(redis, req.user!.username, req.params.name, Number(req.params.id))
      res.json({ ok: true, aclVersion: version, revoked: result, boundMs: config.node.aclPollMs })
    }),
  )

  r.post(
    '/admin/entries/:node/:id/:action(pin|unpin|evict)',
    requireAdmin,
    wrap(async (req, res) => {
      const url = nodeUrl(router, req.params.node)
      if (!url) throw new HttpError(404, 'NOT_FOUND', `no node ${req.params.node}`)
      const action = req.params.action
      const out = await fetchJson<{ ok: boolean }>(`${url}/internal/entries/${encodeURIComponent(req.params.id)}/${action === 'evict' ? 'evict' : 'pin'}`, {
        method: 'POST',
        headers: H,
        body: action === 'evict' ? undefined : { pinned: action === 'pin' },
      }).catch(upstream)
      await audit(req.user!.username, `entry.${action}`, `${req.params.node}/${req.params.id}`, { ok: out.ok })
      res.json(out)
    }),
  )

  r.get(
    '/admin/chaos',
    requireAdmin,
    wrap(async (_req, res) => res.json(await originStats(40))),
  )
  r.post(
    '/admin/chaos',
    requireAdmin,
    wrap(async (req, res) => {
      const out = await fetchJson(`${config.origin.url}/chaos`, { method: 'POST', headers: H, body: req.body }).catch(upstream)
      await audit(req.user!.username, 'origin.chaos', 'origin', req.body as Record<string, unknown>)
      res.json(out)
    }),
  )
  r.post(
    '/admin/origin/mutate',
    requireAdmin,
    wrap(async (req, res) => {
      const { ns, path } = z.object({ ns: z.string().min(1), path: z.string().min(1) }).parse(req.body)
      const out = await fetchJson(`${config.origin.url}/mutate`, { method: 'POST', headers: H, body: { key: `${ns}/${path}` }, timeoutMs: 30_000 }).catch(upstream)
      await audit(req.user!.username, 'origin.mutate', `${ns}/${path}`, out as Record<string, unknown>)
      res.json(out)
    }),
  )
  r.post(
    '/admin/stats/reset',
    requireAdmin,
    wrap(async (req, res) => {
      const nodes = [...router.known.values()].filter((n) => n.alive)
      const epochs = await Promise.all(nodes.map((n) => fetchJson<{ epoch: number }>(`${n.url}/internal/stats/reset`, { method: 'POST', headers: H }).then((x) => ({ node: n.id, epoch: x.epoch })).catch(() => ({ node: n.id, epoch: null }))))
      await fetchJson(`${config.origin.url}/stats/reset`, { method: 'POST', headers: H }).catch(() => undefined)
      await audit(req.user!.username, 'stats.reset', 'fleet', { epochs })
      res.json({ epochs })
    }),
  )
  r.get(
    '/admin/audit',
    requireAdmin,
    wrap(async (_req, res) => res.json({ audit: await recentAudit(40) })),
  )

  r.post(
    '/sim/run',
    requireAuth,
    wrap(async (req, res) => {
      const b = z
        .object({
          capacityMb: z.number().int().min(16).max(8192).default(256),
          zipfS: z.number().min(0.5).max(1.5).default(0.9),
          scanFiles: z.number().int().min(0).max(64).default(12),
          scanFileMb: z.number().int().min(1).max(1024).default(64),
          requests: z.number().int().min(1000).max(200_000).default(60_000),
          seed: z.number().int().default(42),
        })
        .parse(req.body ?? {})
      res.json(runSimulation({ capacityBytes: b.capacityMb << 20, zipfS: b.zipfS, scanFiles: b.scanFiles, scanFileBytes: b.scanFileMb << 20, requests: b.requests, seed: b.seed }))
    }),
  )
  return r
}
