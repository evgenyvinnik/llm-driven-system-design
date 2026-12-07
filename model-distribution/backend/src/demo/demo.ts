/**
 * Demo script: drives the running stack through the story the screenshots
 * show. Run it after `npm run db:seed` against a fresh fleet (a few minutes):
 *
 *   1. v1 is distributed and rolled out to the whole fleet in waves.
 *   2. v2 is distributed through chaos: a host killed mid-transfer and restarted
 *      (it resumes from its bitmap), corrupt chunks in transit and on a peer's
 *      disk (caught, re-fetched, source penalized). Then rolled out.
 *   3. v3 is deliberately unhealthy: the canary fails its health checks, the
 *      rollout halts and rolls the canary back to v2 from disk.
 *   4. v2.1-hotfix arrives with a forged manifest: every host refuses it before
 *      fetching a byte.
 *   5. The strategy and seeding experiments run.
 *   6. v4 starts distributing slowly (low fleet cap, one straggler, one host
 *      that never comes back) and is left in progress for the screenshots.
 *
 * API_URL picks the API (default http://localhost:3000).
 */
const API = `${process.env.API_URL ?? 'http://localhost:3000'}/api/v1`

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let cookie = ''

async function call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, as = cookie): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), cookie: as },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const data = (await res.json().catch(() => ({}))) as T & { error?: { message: string } }
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${data.error?.message ?? ''}`)
  return data
}

async function login(username: string): Promise<string> {
  const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'password123' }) })
  if (!res.ok) throw new Error(`login ${username} failed: ${res.status}`)
  return res.headers.get('set-cookie')!.split(';')[0]
}

interface Live {
  live: { chunkCount: number; hosts: { live: boolean; haveCount: number }[] } | null
  distribution: { id: string; status: string; summary: { timeToAllCompleteS?: number; originCopies?: number } | null }
}

async function progress(id: string): Promise<{ p: number; status: string; data: Live }> {
  const data = await call<Live>('GET', `/distributions/${id}/live`)
  const hosts = data.live?.hosts.filter((h) => h.live) ?? []
  const p = data.live && hosts.length ? hosts.reduce((s, h) => s + h.haveCount, 0) / (hosts.length * data.live.chunkCount) : 0
  return { p, status: data.distribution.status, data }
}

async function distribute(version: string, body: Record<string, unknown> = {}, onProgress?: (p: number) => Promise<void>): Promise<void> {
  const { distribution } = await call<{ distribution: { id: string } }>('POST', '/distributions', { version, ...body })
  for (;;) {
    const { p, status, data } = await progress(distribution.id)
    if (status !== 'running') {
      const s = data.distribution.summary
      console.log(`  ${version}: ${status}${s?.timeToAllCompleteS ? ` in ${s.timeToAllCompleteS.toFixed(1)} s, origin ${s.originCopies?.toFixed(2)} copies` : ''}`)
      return
    }
    if (onProgress) await onProgress(p)
    await sleep(500)
  }
}

async function rollout(version: string, expect: 'completed' | 'rolled_back'): Promise<void> {
  const { rollout: r } = await call<{ rollout: { id: string } }>('POST', '/rollouts', { version, maxUnavailable: 3, bakeSeconds: 1 })
  for (;;) {
    const { rollout: x } = await call<{ rollout: { status: string; currentWave: number; haltedReason: string | null } }>('GET', `/rollouts/${r.id}`)
    if (x.status === 'awaiting_promotion') await call('POST', `/rollouts/${r.id}/promote`, { expectedWave: x.currentWave })
    if (['completed', 'rolled_back', 'halted'].includes(x.status)) {
      console.log(`  rollout ${version}: ${x.status}${x.haltedReason ? ` (${x.haltedReason})` : ''}`)
      if (x.status !== expect) throw new Error(`rollout of ${version} ended ${x.status}, expected ${expect}`)
      return
    }
    await sleep(700)
  }
}

async function waitExperiments(ids: string[]): Promise<void> {
  for (const id of ids) {
    for (;;) {
      const { experiment } = await call<{ experiment: { status: string; name: string } }>('GET', `/experiments/${id}`)
      if (experiment.status === 'completed' || experiment.status === 'failed') {
        console.log(`  experiment "${experiment.name}": ${experiment.status}`)
        break
      }
      await sleep(2000)
    }
  }
}

async function main(): Promise<void> {
  cookie = await login('alice')
  const admin = await login('admin')

  console.log('1. v1: distribute and roll out')
  await call('POST', '/releases', { version: 'v1', sizeMiB: 64, notes: 'baseline model' })
  await distribute('v1')
  await rollout('v1', 'completed')

  console.log('2. v2: distribute through chaos, then roll out')
  await call('POST', '/releases', { version: 'v2', sizeMiB: 64, notes: 'retrained weights' })
  const done = new Set<string>()
  await distribute('v2', {}, async (p) => {
    if (p > 0.2 && !done.has('kill')) {
      done.add('kill')
      await call('POST', '/chaos/hosts/h07/kill')
      setTimeout(() => void call('POST', '/chaos/hosts/h07/start').catch(() => undefined), 2500)
    }
    if (p > 0.3 && !done.has('transit')) {
      done.add('transit')
      await call('POST', '/chaos/hosts/h06/corrupt', { mode: 'transit', count: 3 })
    }
    if (p > 0.4 && !done.has('disk')) {
      done.add('disk')
      await call('POST', '/chaos/hosts/h03/corrupt', { mode: 'disk', count: 4 }).catch(() => undefined)
    }
  })
  await rollout('v2', 'completed')

  console.log('3. v3: deliberately unhealthy; the canary halts and rolls back')
  await call('POST', '/releases', { version: 'v3', sizeMiB: 64, healthFaultRate: 0.35, notes: 'regression: loads, but 35% of answers fail' })
  await distribute('v3')
  await rollout('v3', 'rolled_back')

  console.log('4. v2.1-hotfix with a forged manifest')
  await call('POST', '/releases', { version: 'v2.1-hotfix', sizeMiB: 16, notes: 'manifest tampered after signing (test)' })
  await call('POST', '/distributions', { version: 'v2.1-hotfix', tamperManifest: true }, admin)
  for (;;) {
    const { distribution } = await call<{ distribution: { status: string } }>('GET', '/distributions/v2.1-hotfix')
    if (distribution.status !== 'running') {
      console.log(`  forged distribution: ${distribution.status}`)
      break
    }
    await sleep(500)
  }

  console.log('5. experiments')
  const e1 = await call<{ experiment: { id: string } }>('POST', '/experiments', { name: 'Rarest-first vs tree fan-out', kind: 'strategy', fileSizeMiB: 16 })
  const e2 = await call<{ experiment: { id: string } }>('POST', '/experiments', { name: 'Seed a few fast vs spread broadly', kind: 'seeding', fileSizeMiB: 16 })
  await waitExperiments([e1.experiment.id, e2.experiment.id])

  console.log('6. v4: left distributing slowly for the screenshots')
  await call('POST', '/releases', { version: 'v4', sizeMiB: 64, notes: 'next candidate' })
  await call('POST', '/fleet/cap', { mibps: 0.35 })
  await call('POST', '/chaos/hosts/h09/slow', { mibps: 0.1 })
  const { distribution } = await call<{ distribution: { id: string } }>('POST', '/distributions', { version: 'v4' })
  await sleep(6000)
  await call('POST', '/chaos/hosts/h12/kill')
  await sleep(4000)
  const { p } = await progress(distribution.id)
  console.log(`  v4 at ${(p * 100).toFixed(0)}%; h12 killed (never comes back), h09 a straggler.`)
  console.log('  To finish it: POST /api/v1/fleet/cap {"mibps":4} and start h12 from the chaos panel.')
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
