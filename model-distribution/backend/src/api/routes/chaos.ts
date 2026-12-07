/**
 * The chaos panel: real faults against the running fleet. Kill and restart are
 * SIGKILL and respawn through the supervisor; corrupt flips bytes on a host's
 * disk or in the next chunks it serves; slow cuts a host's cap (a straggler);
 * a tracker restart throws away its memory; origin outage fails all or part
 * of its requests.
 */
import { Router } from 'express'
import { z } from 'zod'
import { hostCall, origin, registry, supervisor } from '../../control/fleet.js'
import { requireActor, requireAuth } from '../../shared/auth.js'
import { config } from '../../shared/config.js'
import { asyncHandler, HttpError, notFound } from '../../shared/errors.js'
import { recordEvent } from '../../shared/events.js'
import { FleetCallError } from '../../shared/http.js'

export const chaosRouter = Router()
chaosRouter.use(requireAuth, requireActor)

async function hostById(id: string) {
  const h = (await registry()).find((x) => x.id === id)
  if (!h) throw notFound('Host')
  return h
}

function unreachable(what: string) {
  return (err: unknown) => {
    if (err instanceof FleetCallError && err.status > 0) throw new HttpError(err.status, err.code, err.message)
    throw new HttpError(503, 'UNREACHABLE', `${what} is not answering`)
  }
}

chaosRouter.post(
  '/hosts/:id/:action(kill|start|restart)',
  asyncHandler(async (req, res) => {
    const { id, action } = req.params
    await hostById(id)
    const body = action === 'restart' ? { delayMs: Number(req.body?.delayMs ?? 1000) } : {}
    const result = await supervisor(`/v1/procs/${id}/${action}`, body).catch(unreachable('the supervisor'))
    await recordEvent(`chaos_host_${action}`, 'api', { hostId: id }, { by: req.user!.id })
    res.json(result)
  }),
)

chaosRouter.post(
  '/hosts/:id/corrupt',
  asyncHandler(async (req, res) => {
    const b = z.object({ mode: z.enum(['disk', 'transit']), count: z.number().int().min(1).max(32).default(2), version: z.string().optional(), chunks: z.array(z.number().int().nonnegative()).max(32).optional() }).strict().parse(req.body)
    const result = await hostCall(await hostById(req.params.id), '/v1/admin/corrupt', b).catch(unreachable(req.params.id))
    await recordEvent(`chaos_corrupt_${b.mode}`, 'api', { hostId: req.params.id }, { ...b, result, by: req.user!.id })
    res.json(result)
  }),
)

chaosRouter.post(
  '/hosts/:id/slow',
  asyncHandler(async (req, res) => {
    const b = z.object({ mibps: z.number().min(0.05).max(16).default(0.3), restore: z.boolean().optional() }).strict().parse(req.body ?? {})
    const mibps = b.restore ? config.net.hostCapMiBps : b.mibps
    const result = await hostCall(await hostById(req.params.id), '/v1/admin/cap', { mibps, slowed: !b.restore }).catch(unreachable(req.params.id))
    await recordEvent(b.restore ? 'chaos_unslowed' : 'chaos_slowed', 'api', { hostId: req.params.id }, { capMiBps: mibps, by: req.user!.id })
    res.json(result)
  }),
)

chaosRouter.post(
  '/tracker/restart',
  asyncHandler(async (req, res) => {
    const delayMs = Math.min(15_000, Number(req.body?.delayMs ?? 1500))
    const result = await supervisor('/v1/procs/tracker/restart', { delayMs }).catch(unreachable('the supervisor'))
    await recordEvent('chaos_tracker_restart', 'api', {}, { delayMs, by: req.user!.id })
    res.json(result)
  }),
)

chaosRouter.post(
  '/origin',
  asyncHandler(async (req, res) => {
    const b = z.object({ mode: z.enum(['ok', 'down', 'partial']), errorRate: z.number().min(0).max(1).optional() }).strict().parse(req.body)
    const result = await origin('/v1/admin/outage', b, 5000).catch(unreachable('the origin'))
    await recordEvent('chaos_origin', 'api', {}, { ...b, by: req.user!.id })
    res.json(result)
  }),
)
