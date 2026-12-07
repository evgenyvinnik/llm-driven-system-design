/**
 * Demo: puts the running stack into the state the screenshots show. Run it after
 * `npm run db:seed` with both gateways and both game services up.
 *  1. Makes sure the bot exhibition (spectated, 15 s delay) is live.
 *  2. Crashes the exhibition's writer and waits for the other instance to take
 *     over, so the admin view shows a failover. The supervisor restarts the
 *     crashed instance a few seconds later.
 *  3. Puts Carol into the 10+5 pool with a fresh seek, so her range is visibly
 *     widening (not yet at the cap) for the next minute or so.
 *
 *   GATEWAY=http://localhost:3000 npm run demo
 * @module demo/demo
 */
import { api, login } from '../bot/client.js'

const gw = process.env.GATEWAY || 'http://localhost:3000'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const admin = await login(gw, 'admin')
  const carol = await login(gw, 'carol')

  let exhibition = 'g_demo_exhibition'
  const ex = await api(gw, admin, 'GET', `/api/v1/games/${exhibition}`)
  if (ex.status !== 200 || ex.json.game.status !== 'active') {
    const created = await api(gw, admin, 'POST', '/api/v1/admin/games', { white: 'random-bot', black: 'wander-bot', baseMs: 1_800_000, incrementMs: 0, spectatorDelayMs: 15_000, botThinkMs: 4_000, abortMs: 600_000, source: 'exhibition' })
    exhibition = created.json.gameId
    console.log(`started a new exhibition: ${exhibition}`)
  } else console.log(`exhibition ${exhibition} is live`)

  // Wait until the exhibition has a writer, then kill that writer.
  let holder: string | null = null
  for (let i = 0; i < 20 && !holder; i++) {
    const o = await api(gw, admin, 'GET', '/api/v1/admin/overview')
    holder = o.json.games.find((g: { id: string }) => g.id === exhibition)?.leaseHolder ?? null
    if (!holder) await sleep(500)
  }
  if (!holder) throw new Error('exhibition has no writer')
  const before = (await api(gw, admin, 'GET', '/api/v1/admin/overview')).json.failovers.length
  console.log(`crashing ${holder}, the exhibition's writer`)
  await api(gw, admin, 'POST', `/api/v1/admin/instances/${holder}/crash`)
  for (let i = 0; i < 40; i++) {
    await sleep(500)
    const o = (await api(gw, admin, 'GET', '/api/v1/admin/overview')).json
    const f = o.failovers.find((x: { gameId: string }) => x.gameId === exhibition)
    if (o.failovers.length > before && f) {
      console.log(`failover: ${f.from} → ${f.to} at ply ${f.ply}, token ${f.token}, outage credit ${f.outageCreditMs} ms`)
      break
    }
    if (i === 39) throw new Error('no takeover seen within 20 s')
  }

  await api(gw, carol, 'POST', '/api/v1/seeks', { timeControl: '10+5' })
  const t = (await api(gw, carol, 'GET', '/api/v1/seeks/mine')).json.ticket
  console.log(`carol is seeking ${t.timeControl}: rating ${t.rating}, range ±${t.range}; it widens by ${50} every 5 s`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
