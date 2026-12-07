/**
 * Runs two game-service instances (gs-a, gs-b) and restarts one that dies, after
 * a delay longer than the lease, so a crash demonstrates a takeover by the
 * *other* instance before the restarted one comes back.
 * Children run as `node --import tsx`, so each child pid is the listener's pid.
 * @module game-service/supervisor
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('./index.ts', import.meta.url))
const basePort = Number(process.env.GAME_BASE_PORT || 3100)
const count = Number(process.env.GAME_INSTANCES || 2)
const restartDelayMs = Number(process.env.RESTART_DELAY_MS || 8000)
const names = ['gs-a', 'gs-b', 'gs-c', 'gs-d']
const children = new Map<string, ChildProcess>()
let stopping = false

function start(i: number) {
  const name = names[i] ?? `gs-${i}`
  const port = basePort + i
  const child = spawn(process.execPath, ['--import', 'tsx', entry], {
    env: { ...process.env, PORT: String(port), INSTANCE_NAME: name, SELF_URL: `http://localhost:${port}` },
    stdio: 'inherit',
  })
  children.set(name, child)
  console.log(`[supervisor] started ${name} pid=${child.pid} port=${port}`)
  child.on('exit', (code, signal) => {
    children.delete(name)
    if (stopping) return
    console.log(`[supervisor] ${name} exited (${signal ?? code}); restarting in ${restartDelayMs} ms`)
    setTimeout(() => !stopping && start(i), restartDelayMs)
  })
}

for (let i = 0; i < count; i++) start(i)

function stop() {
  stopping = true
  for (const c of children.values()) c.kill('SIGTERM')
  setTimeout(() => process.exit(0), 1500)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
