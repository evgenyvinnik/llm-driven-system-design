/**
 * The fleet: the tracker's fleet view joined with the registry and the
 * supervisor's process table, plus the live knobs (distribution cap per host
 * or fleet-wide, serving demand, rack link and origin rates).
 */
import { Router } from 'express'
import { z } from 'zod'
import { hostCall, origin, originState, readFleet, registry, supervisor } from '../../control/fleet.js'
import { requireActor, requireAuth } from '../../shared/auth.js'
import { getRedis, getLinkRateBps, keys } from '../../shared/cache.js'
import { config, MiB } from '../../shared/config.js'
import { asyncHandler, HttpError, notFound } from '../../shared/errors.js'
import { recordEvent } from '../../shared/events.js'

export const hostsRouter = Router()
hostsRouter.use(requireAuth)

interface Proc {
  name: string
  pid: number | null
  status: string
  rssKb: number | null
  restarts: number
}

hostsRouter.get(
  '/hosts',
  asyncHandler(async (_req, res) => {
    const [fleet, reg, procs, o] = await Promise.all([
      readFleet(),
      registry(),
      supervisor<{ processes: Proc[] }>('/v1/fleet').catch(() => ({ processes: [] as Proc[] })),
      originState(),
    ])
    const byProc = new Map(procs.processes.map((p) => [p.name, p]))
    res.json({
      at: fleet?.at ?? null,
      stale: !fleet || Date.now() - fleet.at > 3000,
      trackerStartedAt: fleet?.trackerStartedAt ?? null,
      network: {
        originMiBps: o.rateMiBps,
        originOutage: o.outage,
        originErrorRate: o.errorRate,
        rackLinkMiBps: (await getLinkRateBps(config.net.rackLinkMiBps)) / MiB,
        hostNicMiBps: config.net.hostNicMiBps,
        defaultCapMiBps: config.net.hostCapMiBps,
      },
      processes: procs.processes.filter((p) => p.name === 'tracker' || p.name === 'origin').map((p) => ({ name: p.name, pid: p.pid, status: p.status, rssKb: p.rssKb, restarts: p.restarts })),
      hosts: reg.map((r) => {
        const f = fleet?.hosts.find((h) => h.id === r.id)
        const p = byProc.get(r.id)
        return {
          id: r.id,
          rack: r.rack,
          live: f?.live ?? false,
          process: p ? { pid: p.pid, status: p.status, rssKb: p.rssKb, restarts: p.restarts } : null,
          current: f?.current ?? r.currentVersion,
          previous: f?.previous ?? r.previousVersion,
          capMiBps: f?.capMiBps ?? null,
          slowed: f?.slowed ?? false,
          corruptTransitPending: f?.corruptTransitPending ?? 0,
          versions: f?.versions ?? [],
          rates: f?.rates ?? {},
          health: f?.health ?? {},
          serving: f?.serving ?? [],
        }
      }),
    })
  }),
)

const capSchema = z.object({ mibps: z.number().min(0.1).max(16) }).strict()

async function hostById(id: string) {
  const h = (await registry()).find((x) => x.id === id)
  if (!h) throw notFound('Host')
  return h
}

hostsRouter.post(
  '/hosts/:id/cap',
  requireActor,
  asyncHandler(async (req, res) => {
    const { mibps } = capSchema.parse(req.body)
    const result = await hostCall(await hostById(req.params.id), '/v1/admin/cap', { mibps }).catch(() => {
      throw new HttpError(503, 'HOST_UNREACHABLE', `${req.params.id} is not answering`)
    })
    await recordEvent('cap_changed', 'api', { hostId: req.params.id }, { capMiBps: mibps, by: req.user!.id })
    res.json(result)
  }),
)

hostsRouter.post(
  '/fleet/cap',
  requireActor,
  asyncHandler(async (req, res) => {
    const { mibps } = capSchema.parse(req.body)
    const hosts = await registry()
    const results = await Promise.allSettled(hosts.map((h) => hostCall(h, '/v1/admin/cap', { mibps })))
    await recordEvent('fleet_cap_changed', 'api', {}, { capMiBps: mibps, by: req.user!.id })
    res.json({ capMiBps: mibps, updated: results.filter((r) => r.status === 'fulfilled').length, of: hosts.length })
  }),
)

hostsRouter.post(
  '/hosts/:id/serving',
  requireActor,
  asyncHandler(async (req, res) => {
    const { mibps } = z.object({ mibps: z.number().min(0).max(16) }).strict().parse(req.body)
    res.json(await hostCall(await hostById(req.params.id), '/v1/admin/serving', { mibps }))
  }),
)

hostsRouter.post(
  '/network',
  requireActor,
  asyncHandler(async (req, res) => {
    const b = z.object({ rackLinkMiBps: z.number().min(0.5).max(64).optional(), originMiBps: z.number().min(0.5).max(64).optional() }).strict().parse(req.body)
    if (b.rackLinkMiBps !== undefined) await getRedis().set(keys.linkRate, String(b.rackLinkMiBps))
    if (b.originMiBps !== undefined) await origin('/v1/admin/rate', { mibps: b.originMiBps }, 5000)
    await recordEvent('network_changed', 'api', {}, { ...b, by: req.user!.id })
    res.json(b)
  }),
)
