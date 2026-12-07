/**
 * Demo story: drives a live stack through every behaviour the UI shows, so
 * the dashboard, objects browser, reads log and chaos panel have real data.
 *
 *  1. warm-up: alice and bob read a Zipf mix of small and large files
 *  2. scan: alice reads the big dataset files once (the admission filter streams them through)
 *  3. version change: a new version of shared/catalog.json at the origin
 *  4. stale-if-error: an origin outage for two files; tenant-a may serve stale, tenant-b may not
 *  5. denied: bob reads a hot tenant-a file
 *  6. revocation: tenant-b loses shared, bob is denied, the grant is restored
 *  7. pin: admin pins shared/models/vocab.bin
 *  8. coalesced fill: four readers of an evicted 64 MiB file over a slow origin
 *  9. eviction during an active read: a slow reader keeps an evicted file alive
 *
 * With HOLD_SECONDS > 0 the slow fill and the slow reader stay open that long
 * (for screenshots); otherwise they are cancelled at the end.
 *   API_URL=http://localhost:3000 HOLD_SECONDS=150 npm run demo:story
 * @module demo/story
 */
import { int } from '../shared/config.js'
import { mulberry32, zipfSampler } from '../sim/prng.js'
import { api, login, read, sleep, type Session } from './client.js'

const HOLD = int('HOLD_SECONDS', 0) * 1000
const WARM_MS = int('WARM_SECONDS', 35) * 1000
const rand = mulberry32(5)
const log = (msg: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)

interface Entry {
  id: string
  node: string
  ns: string
  path: string
  state: string
}

async function entriesFor(admin: Session, ns: string, path: string): Promise<Entry[]> {
  const r = await api<{ entries: Entry[] }>(admin, 'GET', `/entries?ns=${ns}&q=${encodeURIComponent(path)}`)
  return r.entries.filter((e) => e.path === path && e.state === 'complete')
}

async function evictAll(admin: Session, ns: string, path: string) {
  for (const e of await entriesFor(admin, ns, path)) await api(admin, 'POST', `/admin/entries/${e.node}/${e.id}/evict`)
}

async function main() {
  const [admin, alice, bob] = await Promise.all([login('admin'), login('alice'), login('bob')])
  await api(admin, 'POST', '/admin/chaos', { disarmAll: true, latencyMs: 120, bandwidthBps: 24 * 1024 * 1024 })
  await api(admin, 'POST', '/admin/stats/reset')
  log('stats reset, chaos disarmed')

  // Stale candidates: cached now, then left alone until their max-age (30 s) has passed.
  const staleA = 'tenant-a/configs/file-0007.bin'
  const staleB = 'tenant-b/configs/file-0007.bin'
  log(`cache the stale-if-error candidates: ${(await read(alice, staleA)).cache}, ${(await read(bob, staleB)).cache}`)

  // 1. warm-up
  const files = async (s: Session) => {
    const me = await api<{ user: { namespaces: string[] } }>(s, 'GET', '/auth/me')
    const out: string[] = []
    for (const ns of me.user.namespaces) {
      const l = await api<{ objects: { path: string }[] }>(s, 'GET', `/origin/objects?ns=${ns}`)
      out.push(...l.objects.map((o) => `${ns}/${o.path}`).filter((p) => !p.includes('datasets/scan-') && !p.endsWith('file-0007.bin') && !p.includes('base-weights') && !p.includes('ranker-v2')))
    }
    return out.sort(() => rand() - 0.5)
  }
  const pools = [
    { s: alice, files: await files(alice) },
    { s: bob, files: await files(bob) },
  ]
  const started = Date.now()
  let n = 0
  await Promise.all(
    Array.from({ length: 8 }, async (_, w) => {
      const p = pools[w % 2]
      const sample = zipfSampler(p.files.length, 1.05, rand)
      while (Date.now() - started < WARM_MS) {
        await read(p.s, p.files[sample()])
        n++
      }
    }),
  )
  log(`warm-up: ${n} reads in ${((Date.now() - started) / 1000).toFixed(0)} s`)

  // 2. scan
  for (let i = 0; i < 4; i++) {
    const r = await read(alice, `tenant-a/datasets/scan-${i}.bin`)
    log(`scan-${i}: ${r.cache} admission=${r.headers.get('x-cache-admission')} ${(r.bytes / 1048576).toFixed(0)} MiB`)
  }

  // 3. version change
  log(`catalog v1: ${(await read(alice, 'shared/catalog.json')).cache}`)
  const mutated = await api<{ etag: string; version: number }>(admin, 'POST', '/admin/origin/mutate', { ns: 'shared', path: 'catalog.json' })
  log(`origin published catalog.json v${mutated.version}; waiting out max-age (10 s)`)
  await sleep(10_500)
  const v2 = await read(alice, 'shared/catalog.json')
  log(`catalog after change: ${v2.cache} etag=${v2.headers.get('etag')}`)

  // 4. stale-if-error (the candidates were validated before the warm-up, > 30 s ago)
  await api(admin, 'POST', '/admin/chaos', { arm: { name: 'outage', count: 1000, pathFilter: 'configs/file-0007.bin' } })
  const sa = await read(alice, staleA)
  const sb = await read(bob, staleB)
  log(`outage: tenant-a → ${sa.status} ${sa.cache} stale=${sa.headers.get('x-cache-stale-seconds')}s; tenant-b → ${sb.status} ${sb.headers.get('x-cache')}`)

  // 5. denied
  for (const p of ['tenant-a/configs/file-0001.bin', 'tenant-a/models/encoder-v3.bin']) {
    const r = await read(bob, p)
    log(`bob reads ${p}: ${r.status} ${r.headers.get('x-cache')}`)
  }

  // 6. revocation
  const ns = await api<{ namespaces: { name: string; grants: { id: number; principal: string }[] }[] }>(admin, 'GET', '/namespaces')
  const grant = ns.namespaces.find((x) => x.name === 'shared')!.grants.find((g) => g.principal === 'tenant-b')
  if (grant) {
    await api(admin, 'DELETE', `/admin/namespaces/shared/grants/${grant.id}`)
    await sleep(1200)
    log(`after revoking tenant-b on shared, bob reads shared/assets/file-0002.bin: ${(await read(bob, 'shared/assets/file-0002.bin')).status}`)
    await api(admin, 'POST', '/admin/namespaces/shared/grants', { principalType: 'tenant', principal: 'tenant-b' })
    await sleep(1200)
    log(`grant restored: ${(await read(bob, 'shared/assets/file-0002.bin')).status}`)
  }

  // 7. pin
  await read(alice, 'shared/models/vocab.bin')
  for (const e of await entriesFor(admin, 'shared', 'models/vocab.bin')) await api(admin, 'POST', `/admin/entries/${e.node}/${e.id}/pin`)
  log('pinned shared/models/vocab.bin')

  const controller = new AbortController()
  const background: Promise<unknown>[] = []

  // 9. eviction during an active read
  await read(alice, 'tenant-a/models/ranker-v2.bin')
  background.push(read(alice, 'tenant-a/models/ranker-v2.bin', { bytesPerSecond: HOLD ? 160 * 1024 : 4 * 1024 * 1024, signal: controller.signal }))
  await sleep(1500)
  await evictAll(admin, 'tenant-a', 'models/ranker-v2.bin')
  log('evicted tenant-a/models/ranker-v2.bin while alice is still reading it')

  // 8. coalesced fill over a slow origin
  await evictAll(admin, 'shared', 'models/base-weights.bin')
  await api(admin, 'POST', '/admin/chaos', { bandwidthBps: HOLD ? 384 * 1024 : 8 * 1024 * 1024 })
  for (const s of [alice, bob, alice, bob]) {
    background.push(read(s, 'shared/models/base-weights.bin', { signal: controller.signal }).then((r) => log(`base-weights reader (${s.user}): ${r.cache ?? r.error}`)))
    await sleep(300)
  }
  await sleep(1000)
  await api(admin, 'POST', '/admin/chaos', { bandwidthBps: 24 * 1024 * 1024 })
  log('4 readers share one slow fill of shared/models/base-weights.bin')

  if (HOLD) {
    log(`holding the slow fill and the slow reader for ${HOLD / 1000} s`)
    await sleep(HOLD)
    controller.abort()
  } else {
    await Promise.all(background)
  }
  await Promise.allSettled(background)
  const d = await api<{ totals: { requestHitRatio: number; byteHitRatio: number; originBytesSaved: number } }>(admin, 'GET', '/dashboard')
  log(`done: request hit ${(d.totals.requestHitRatio * 100).toFixed(1)}%, byte hit ${(d.totals.byteHitRatio * 100).toFixed(1)}%, origin bytes saved ${(d.totals.originBytesSaved / 1048576).toFixed(0)} MiB`)
}

main().catch((err) => {
  console.error('demo failed:', err)
  process.exit(1)
})
