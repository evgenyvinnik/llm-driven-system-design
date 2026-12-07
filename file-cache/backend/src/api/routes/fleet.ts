/**
 * GET /dashboard   fleet-wide and per-node numbers (polled by the UI)
 * GET /entries     the objects browser, filtered to namespaces you can read
 * GET /reads       recent requests (your own; admins see everyone's)
 * GET /ring        membership, shares and ring events
 * @module api/routes/fleet
 */
import { Router } from 'express'
import { z } from 'zod'
import { wrap } from '../../shared/errors.js'
import { requireAuth } from '../auth.js'
import { readableNamespaces } from '../services/acl-admin.js'
import { aggregate, fleetAccessLog, fleetEntries, nodeStats, originStats } from '../services/fleet.js'
import type { RingRouter } from '../services/router.js'

export function fleetRoutes(router: RingRouter) {
  const r = Router()
  r.get(
    '/dashboard',
    requireAuth,
    wrap(async (req, res) => {
      const [rows, origin, readable] = await Promise.all([nodeStats(router), originStats(15), readableNamespaces(req.user!)])
      const ring = router.snapshot()
      const totals = aggregate(rows)
      // Fill lists name files: members only see fills in namespaces they can read.
      if (req.user!.role !== 'admin') {
        const ok = new Set(readable)
        totals.inFlight = totals.inFlight.filter((f) => ok.has(f.ns))
        totals.recentFills = totals.recentFills.filter((f) => ok.has(f.ns))
        for (const r of rows) if (r.stats) r.stats.fills.inFlight = r.stats.fills.inFlight.filter((f: { ns: string }) => ok.has(f.ns))
      }
      res.json({
        generatedAt: Date.now(),
        totals,
        nodes: rows.map((row) => ({
          id: row.id,
          url: row.url,
          alive: row.alive,
          reachable: row.reachable,
          error: row.error,
          share: ring.shares[row.id] ?? 0,
          inRing: ring.nodes.find((n) => n.id === row.id)?.inRing ?? false,
          stats: row.stats ? { ...row.stats, fills: { ...row.stats.fills, recent: undefined } } : null,
        })),
        origin: req.user!.role === 'admin' ? origin : { ...origin, stats: origin.stats ? { ...origin.stats, recent: [], fetchesByPath: {} } : null },
        ring,
      })
    }),
  )
  r.get(
    '/entries',
    requireAuth,
    wrap(async (req, res) => {
      const q = z.object({ ns: z.string().optional(), state: z.string().optional(), node: z.string().optional(), q: z.string().optional() }).parse(req.query)
      const allowed = new Set(await readableNamespaces(req.user!))
      let entries = (await fleetEntries(router, q.ns)).filter((e) => allowed.has(e.ns))
      if (q.state) entries = entries.filter((e) => e.state === q.state)
      if (q.node) entries = entries.filter((e) => e.node === q.node)
      if (q.q) entries = entries.filter((e) => String(e.path).includes(q.q!))
      // Notable entries first (fills, in-use evictions, streaming-only, pins, old versions), then most recently used.
      const rank = (e: { state: string; pinned: boolean; superseded: boolean; refCount: number }) =>
        e.state === 'filling' ? 0 : e.state === 'evicting' ? 1 : e.state === 'transient' ? 2 : e.pinned ? 3 : e.superseded ? 4 : e.refCount > 0 ? 5 : 6
      entries.sort((a, b) => rank(a) - rank(b) || b.lastAccess - a.lastAccess)
      res.json({ total: entries.length, entries: entries.slice(0, 500) })
    }),
  )
  r.get(
    '/reads',
    requireAuth,
    wrap(async (req, res) => {
      const limit = Math.min(300, Number(req.query.limit ?? 100))
      let records = await fleetAccessLog(router, limit)
      if (req.user!.role !== 'admin') records = records.filter((x) => x.user === req.user!.username)
      res.json({ records })
    }),
  )
  r.get('/ring', requireAuth, (_req, res) => res.json(router.snapshot()))
  return r
}
