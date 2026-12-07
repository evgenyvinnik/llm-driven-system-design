/**
 * Controller entry point: distribution completion, the rollout loop and the
 * experiment runner. Only one controller acts at a time: each holds a
 * PostgreSQL session advisory lock, and a second instance waits as a standby
 * until the lock frees (its holder died or lost its connection).
 */
import type pg from 'pg'
import express from 'express'
process.env.SERVICE_NAME ??= 'controller'
const { config } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { pool } = await import('../shared/db.js')
const { closeRedis } = await import('../shared/cache.js')
const { listenWithRetry } = await import('../shared/http.js')
const { metricsHandler } = await import('../shared/metrics.js')
const { checkDistributions } = await import('./distributions.js')
const { tickRollouts } = await import('./rollouts.js')
const { tickExperiments } = await import('./experiments.js')

const LOCK_KEY = 7_340_014
let lockClient: pg.PoolClient | null = null
let leader = false

async function ensureLeader(): Promise<boolean> {
  if (leader && lockClient) return true
  try {
    if (!lockClient) {
      lockClient = await pool.connect()
      lockClient.on('error', () => {
        leader = false
        lockClient = null
      })
    }
    const { rows } = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY])
    leader = rows[0].ok
    if (leader) logger.info('controller is the leader')
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'leader check failed')
    lockClient?.release(true)
    lockClient = null
    leader = false
  }
  return leader
}

function loop(name: string, everyMs: number, fn: () => Promise<void>) {
  let running = false
  return setInterval(() => {
    if (running) return
    running = true
    void (leader ? fn() : Promise.resolve())
      .catch((err) => logger.warn({ err: (err as Error).message, loop: name }, 'controller loop failed'))
      .finally(() => (running = false))
  }, everyMs)
}

await ensureLeader()
const timers = [
  setInterval(() => void ensureLeader(), 2000),
  loop('distributions', 1000, checkDistributions),
  loop('rollouts', config.controller.tickMs, tickRollouts),
  loop('experiments', 1000, tickExperiments),
]

const app = express()
app.get('/health', (_req, res) => res.json({ status: 'ok', leader }))
app.get('/metrics', metricsHandler)
const server = await listenWithRetry(app, config.controllerPort, 'controller')

async function shutdown(signal: string) {
  logger.info({ signal }, 'controller shutting down')
  timers.forEach(clearInterval)
  server.close()
  lockClient?.release()
  await Promise.allSettled([pool.end(), closeRedis()])
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
