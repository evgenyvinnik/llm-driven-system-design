/**
 * Tracker entry point. On start it knows nothing about chunks: it loads the
 * registry, running distributions and strikes from PostgreSQL, and rebuilds
 * the chunk view from the first round of host heartbeats. It records how long
 * that took as a `tracker_view_rebuilt` event.
 */
process.env.SERVICE_NAME ??= 'tracker'
const { config, MiB } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { pool } = await import('../shared/db.js')
const { getRedis, closeRedis, getLinkRateBps, keys } = await import('../shared/cache.js')
const { listenWithRetry } = await import('../shared/http.js')
const { recordEvent } = await import('../shared/events.js')
const { Swarm } = await import('./swarm.js')
const { createTrackerApp } = await import('./app.js')
const { flushTransfers, loadDistributions, loadRegistry, markHostLost } = await import('./persist.js')
const { fleetView, liveView } = await import('./views.js')

const swarm = new Swarm()

async function boot(): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await loadRegistry(swarm)
      await loadDistributions(swarm)
      return
    } catch (err) {
      logger.warn({ err: (err as Error).message, attempt }, 'tracker boot: database not ready, retrying')
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}
await boot()
const server = await listenWithRetry(createTrackerApp(swarm), config.trackerPort, 'tracker')
void recordEvent('tracker_started', 'tracker', {}, { registry: swarm.registry.size, distributions: swarm.dists.size })

let rebuilt = false
const lostAt = new Map<string, number>()

async function originRateBps(): Promise<number> {
  const raw = await getRedis().get(`${config.keyPrefix}origin:state`).catch(() => null)
  const rate = raw ? Number((JSON.parse(raw) as { rateMiBps?: number }).rateMiBps) : config.net.originMiBps
  return (Number.isFinite(rate) ? rate : config.net.originMiBps) * MiB
}

async function tick(): Promise<void> {
  swarm.expireAssignments()
  const now = Date.now()
  // Liveness: a host that stops heartbeating is lost; a registered host never seen since start counts too.
  for (const id of new Set([...swarm.registry.keys(), ...swarm.hosts.keys()])) {
    const h = swarm.hosts.get(id)
    const silentFor = h ? now - h.lastSeen : now - swarm.startedAt
    if (silentFor >= config.tracker.hostTimeoutMs && !lostAt.has(id)) {
      lostAt.set(id, now)
      void markHostLost(id).catch(() => undefined)
      void recordEvent('host_lost', 'tracker', { hostId: id }, { silentForMs: silentFor, seenSinceStart: !!h })
    } else if (silentFor < config.tracker.hostTimeoutMs) lostAt.delete(id)
  }
  if (!rebuilt) {
    const expected = [...swarm.registry.keys()]
    const reported = expected.filter((id) => swarm.hosts.has(id))
    if (reported.length === expected.length || now - swarm.startedAt > 6000) {
      rebuilt = true
      let chunks = 0
      for (const h of swarm.hosts.values()) for (const v of h.versions.values()) chunks += v.have.count()
      void recordEvent('tracker_view_rebuilt', 'tracker', {}, { hostsReported: reported.length, expected: expected.length, chunksKnown: chunks, ms: now - swarm.startedAt })
      logger.info({ hostsReported: reported.length, chunks, ms: now - swarm.startedAt }, 'view rebuilt from host reports')
    }
  }
  const redis = getRedis()
  const linkBps = await getLinkRateBps(config.net.rackLinkMiBps)
  const originBps = await originRateBps()
  const pipe = redis.pipeline()
  let latest: { id: string; at: number } | null = null
  for (const d of swarm.dists.values()) {
    if (!latest || d.startedAt > latest.at) latest = { id: d.id, at: d.startedAt }
    const fresh = d.status === 'running' || (d.completedAt !== null && now - d.completedAt < 30_000)
    if (fresh) pipe.set(keys.live(d.id), JSON.stringify(liveView(swarm, d, linkBps, originBps)), 'EX', 86_400)
  }
  if (latest) pipe.set(keys.liveLatest, latest.id, 'EX', 86_400)
  pipe.set(keys.fleet, JSON.stringify(fleetView(swarm, linkBps)), 'EX', 60)
  await pipe.exec().catch((err) => logger.warn({ err: err.message }, 'snapshot publish failed'))
  await flushTransfers()
}

let ticking = false
const tickTimer = setInterval(() => {
  if (ticking) return
  ticking = true
  void tick()
    .catch((err) => logger.warn({ err: (err as Error).message }, 'tracker tick failed'))
    .finally(() => (ticking = false))
}, config.tracker.snapshotMs)

let refreshes = 0
const refreshTimer = setInterval(() => {
  void (async () => {
    if (++refreshes % 5 === 0) await loadRegistry(swarm)
    const added = await loadDistributions(swarm)
    if (added.length > 0) logger.info({ added }, 'distributions loaded')
  })().catch((err) => logger.warn({ err: (err as Error).message }, 'distribution refresh failed'))
}, 1000)

async function shutdown(signal: string) {
  logger.info({ signal }, 'tracker shutting down')
  clearInterval(tickTimer)
  clearInterval(refreshTimer)
  server.close()
  server.closeAllConnections?.()
  await flushTransfers().catch(() => undefined)
  await Promise.allSettled([pool.end(), closeRedis()])
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
