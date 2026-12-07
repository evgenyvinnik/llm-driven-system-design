/**
 * The fleet supervisor: starts the tracker, the origin and HOST_COUNT host
 * processes, restarts any that crash, and gives the chaos panel real process
 * control. A chaos kill is a SIGKILL and is NOT restarted (that's "a host that
 * never comes back") until someone starts it again; a tracker restart is a
 * SIGKILL followed by a fresh process with an empty memory.
 *
 * It plays the provisioning system's part too: it hands every host the pinned
 * release public key. Hosts are spawned as `node --import tsx` (or compiled
 * JS) so the PID held here is the real listener.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { mkdirSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import express from 'express'
process.env.SERVICE_NAME ??= 'supervisor'
const { config, hostIds, hostPort, rackOf } = await import('../shared/config.js')
const { logger } = await import('../shared/logger.js')
const { requireFleetToken } = await import('../shared/auth.js')
const { errorHandler, HttpError } = await import('../shared/errors.js')
const { listenWithRetry } = await import('../shared/http.js')
const { privateKeyFromSeed, publicKeyBase64 } = await import('../domain/manifest.js')

interface Proc {
  name: string
  kind: 'tracker' | 'origin' | 'host'
  entry: string
  port: number
  env: Record<string, string>
  child: ChildProcess | null
  status: 'starting' | 'running' | 'killed' | 'crashed' | 'stopped'
  wanted: boolean
  startedAt: number | null
  restarts: number
  rssKb: number | null
}

const logDir = join(config.dataDir, 'logs')
mkdirSync(logDir, { recursive: true })
const pubkey = config.signing.publicKey || publicKeyBase64(privateKeyFromSeed(config.signing.seedHex))
const procs = new Map<string, Proc>()

function add(name: string, kind: Proc['kind'], entry: string, port: number, env: Record<string, string> = {}) {
  procs.set(name, { name, kind, entry, port, env, child: null, status: 'stopped', wanted: false, startedAt: null, restarts: 0, rssKb: null })
}
add('tracker', 'tracker', 'tracker', config.trackerPort)
add('origin', 'origin', 'origin', config.originPort)
for (const id of hostIds()) {
  add(id, 'host', 'host', hostPort(id), { HOST_ID: id, HOST_RACK: rackOf(id), HOST_PORT: String(hostPort(id)), RELEASE_PUBLIC_KEY: pubkey })
}

function args(entry: string): string[] {
  return config.fleetRuntime === 'dist' ? [join('dist', entry, 'index.js')] : ['--import', 'tsx', join('src', entry, 'index.ts')]
}

function start(p: Proc): void {
  if (p.child) return
  const fd = openSync(join(logDir, `${p.name}.log`), 'a')
  const child = spawn(process.execPath, args(p.entry), {
    cwd: config.backendRoot,
    env: { ...process.env, ...p.env, SERVICE_NAME: p.name },
    stdio: ['ignore', fd, fd],
  })
  closeSync(fd)
  p.child = child
  p.wanted = true
  p.status = 'running'
  p.startedAt = Date.now()
  child.on('exit', (code, signal) => {
    p.child = null
    if (p.status === 'killed' || !p.wanted) return
    p.status = 'crashed'
    logger.warn({ name: p.name, code, signal }, 'fleet process exited; restarting in 1s')
    p.restarts++
    setTimeout(() => p.wanted && !p.child && start(p), 1000)
  })
}

function kill(p: Proc, signal: NodeJS.Signals = 'SIGKILL'): void {
  p.wanted = false
  p.status = 'killed'
  p.child?.kill(signal)
}

async function restart(p: Proc, delayMs = 300): Promise<void> {
  const child = p.child
  kill(p)
  if (child) await new Promise<void>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve() : child.once('exit', () => resolve())))
  await new Promise((r) => setTimeout(r, delayMs))
  start(p)
}

function sampleRss(): void {
  const pids = [...procs.values()].map((p) => p.child?.pid).filter((x): x is number => !!x)
  if (pids.length === 0) return
  execFile('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], (err, stdout) => {
    if (err) return
    const rss = new Map(
      stdout
        .trim()
        .split('\n')
        .map((l) => l.trim().split(/\s+/).map(Number) as [number, number]),
    )
    for (const p of procs.values()) p.rssKb = p.child?.pid ? (rss.get(p.child.pid) ?? null) : null
  })
}

const app = express()
app.use(express.json())
app.get('/health', (_req, res) => res.json({ status: 'ok' }))
app.use('/v1', requireFleetToken)
app.get('/v1/fleet', (_req, res) => {
  res.json({
    runtime: config.fleetRuntime,
    processes: [...procs.values()].map((p) => ({
      name: p.name,
      kind: p.kind,
      port: p.port,
      pid: p.child?.pid ?? null,
      status: p.status,
      startedAt: p.startedAt,
      restarts: p.restarts,
      rssKb: p.rssKb,
    })),
  })
})
function lookup(name: string): Proc {
  const p = procs.get(name)
  if (!p) throw new HttpError(404, 'NOT_FOUND', `no fleet process ${name}`)
  return p
}
app.post('/v1/procs/:name/kill', (req, res) => {
  const p = lookup(req.params.name)
  kill(p)
  logger.warn({ name: p.name }, 'chaos: SIGKILL')
  res.json({ name: p.name, status: p.status })
})
app.post('/v1/procs/:name/start', (req, res) => {
  const p = lookup(req.params.name)
  start(p)
  res.json({ name: p.name, status: p.status, pid: p.child?.pid ?? null })
})
app.post('/v1/procs/:name/restart', (req, res, next) => {
  const p = lookup(req.params.name)
  const delayMs = Math.min(30_000, Math.max(0, Number(req.body?.delayMs ?? 300)))
  restart(p, delayMs)
    .then(() => res.json({ name: p.name, status: p.status, pid: p.child?.pid ?? null }))
    .catch(next)
})
app.use(errorHandler)

for (const p of procs.values()) start(p)
const server = await listenWithRetry(app, config.supervisorPort, 'supervisor')
const rssTimer = setInterval(sampleRss, 5000)
logger.info({ hosts: config.hostCount, runtime: config.fleetRuntime, dataDir: config.dataDir }, 'fleet started')

async function shutdown(signal: string) {
  logger.info({ signal }, 'supervisor stopping fleet')
  clearInterval(rssTimer)
  server.close()
  const children = [...procs.values()].map((p) => p.child).filter((c): c is ChildProcess => !!c)
  for (const p of procs.values()) {
    p.wanted = false
    p.status = 'stopped'
    p.child?.kill('SIGTERM')
  }
  await Promise.race([
    Promise.all(children.map((c) => new Promise<void>((r) => (c.exitCode !== null ? r() : c.once('exit', () => r()))))),
    new Promise((r) => setTimeout(r, 4000)),
  ])
  for (const c of children) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
