/**
 * Load generator: a Zipf workload over the seeded small and large files, with
 * an optional one-time scan of the big dataset files in the middle, to show
 * the admission filter at work. Reports hit ratios as the client saw them,
 * before and after the scan.
 *
 *   API_URL=http://localhost:3000 LOAD_USERS=alice,bob DURATION_S=40 CONCURRENCY=8 SCAN=1 npm run load
 * @module loadgen
 */
import { int, float } from '../shared/config.js'
import { mulberry32, zipfSampler } from '../sim/prng.js'
import { api, login, read, type Session } from '../demo/client.js'

interface Obj {
  ns: string
  path: string
  size: number
}

const duration = int('DURATION_S', 40) * 1000
const concurrency = int('CONCURRENCY', 8)
const zipfS = float('ZIPF_S', 1.0)
const doScan = process.env.SCAN !== '0'
const users = (process.env.LOAD_USERS || 'alice,bob').split(',')
const rand = mulberry32(int('SEED', 11))

interface Phase {
  requests: number
  hits: number
  bytes: number
  hitBytes: number
  errors: number
  statuses: Record<string, number>
}
const phase = (): Phase => ({ requests: 0, hits: 0, bytes: 0, hitBytes: 0, errors: 0, statuses: {} })
const phases = { before: phase(), after: phase() }
const HIT = new Set(['HIT', 'COALESCED', 'REVALIDATED', 'STALE'])

async function catalog(s: Session): Promise<Obj[]> {
  const me = await api<{ user: { namespaces: string[] } }>(s, 'GET', '/auth/me')
  const out: Obj[] = []
  for (const ns of me.user.namespaces) {
    const list = await api<{ objects: { path: string; size: number }[] }>(s, 'GET', `/origin/objects?ns=${ns}`)
    for (const o of list.objects) out.push({ ns, path: o.path, size: o.size })
  }
  return out
}

function shuffled<T>(xs: T[]): T[] {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

async function main() {
  const sessions = await Promise.all(users.map((u) => login(u)))
  const perUser = await Promise.all(sessions.map(async (s) => ({ s, objs: await catalog(s) })))
  const workloads = perUser.map(({ s, objs }) => {
    const pool = shuffled(objs.filter((o) => !o.path.startsWith('datasets/scan-')))
    return { s, pool, sample: zipfSampler(pool.length, zipfS, rand), scan: objs.filter((o) => o.path.startsWith('datasets/scan-')) }
  })
  const started = Date.now()
  let scanned = false
  console.log(`load: ${users.join(',')} x ${concurrency} workers for ${duration / 1000}s, zipf s=${zipfS}, scan=${doScan}`)

  const record = (p: Phase, r: Awaited<ReturnType<typeof read>>) => {
    p.requests++
    p.statuses[r.cache ?? `HTTP${r.status}`] = (p.statuses[r.cache ?? `HTTP${r.status}`] ?? 0) + 1
    if (r.status !== 200 && r.status !== 206) {
      p.errors++
      return
    }
    p.bytes += r.bytes
    if (r.cache && HIT.has(r.cache)) {
      p.hits++
      p.hitBytes += r.bytes
    }
  }

  const worker = async (w: number) => {
    const wl = workloads[w % workloads.length]
    while (Date.now() - started < duration) {
      const o = wl.pool[wl.sample()]
      const r = await read(wl.s, `${o.ns}/${o.path}`)
      record(scanned ? phases.after : phases.before, r)
    }
  }
  const scanner = async () => {
    await new Promise((r) => setTimeout(r, duration / 2))
    const wl = workloads.find((x) => x.scan.length > 0)
    if (!wl) return
    console.log(`scan: reading ${wl.scan.length} dataset files once (${(wl.scan.reduce((a, o) => a + o.size, 0) / 1048576).toFixed(0)} MiB)`)
    for (const o of wl.scan) {
      const r = await read(wl.s, `${o.ns}/${o.path}`)
      console.log(`  ${o.path}: ${r.status} ${r.cache} admission=${r.headers.get('x-cache-admission')} ${(r.bytes / 1048576).toFixed(0)} MiB in ${r.ms} ms`)
    }
    scanned = true
  }
  await Promise.all([...Array.from({ length: concurrency }, (_, i) => worker(i)), doScan ? scanner() : Promise.resolve()])

  const pct = (a: number, b: number) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-')
  for (const [name, p] of Object.entries(phases)) {
    if (!p.requests) continue
    console.log(`${name.padEnd(6)} requests=${p.requests} request-hit=${pct(p.hits, p.requests - p.errors)} byte-hit=${pct(p.hitBytes, p.bytes)} errors=${p.errors} ${JSON.stringify(p.statuses)}`)
  }
}

main().catch((err) => {
  console.error('load failed:', err)
  process.exit(1)
})
