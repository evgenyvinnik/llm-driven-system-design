/**
 * GET /files/:ns/<path>   the data path, routed to the owning cache node
 * GET /origin/objects     what the origin holds, in namespaces you can read
 *
 * The router authenticates and forwards a signed identity; the node decides.
 * The listing is filtered here too, because an index is a cache of names.
 * @module api/routes/files
 */
import { Router } from 'express'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { HttpError, wrap } from '../../shared/errors.js'
import { fetchJson } from '../../shared/http-json.js'
import { internalHeaders } from '../../shared/internal-auth.js'
import { requireAuth } from '../auth.js'
import { readableNamespaces } from '../services/acl-admin.js'
import type { RingRouter } from '../services/router.js'

export function fileRoutes(router: RingRouter) {
  const r = Router()
  r.get(
    '/files/:ns/*',
    requireAuth,
    wrap(async (req, res) => {
      await router.proxy(req, res, req.user!, req.params.ns, (req.params as Record<string, string>)[0] ?? '')
    }),
  )
  r.get(
    '/origin/objects',
    requireAuth,
    wrap(async (req, res) => {
      const { ns } = z.object({ ns: z.string().min(1) }).parse(req.query)
      const allowed = await readableNamespaces(req.user!)
      if (!allowed.includes(ns)) throw new HttpError(403, 'FORBIDDEN', `you may not read namespace ${ns}`)
      const data = await fetchJson<{ objects: { key: string; size: number; etag: string; lastModified: string }[] }>(`${config.origin.url}/list?prefix=${encodeURIComponent(`${ns}/`)}`, {
        headers: internalHeaders(),
        timeoutMs: 5000,
      })
      res.json({
        namespace: ns,
        objects: data.objects.map((o) => ({ path: o.key.slice(ns.length + 1), size: o.size, etag: o.etag, lastModified: o.lastModified, owner: router.ring.owner(o.key)?.id ?? null })),
      })
    }),
  )
  return r
}
