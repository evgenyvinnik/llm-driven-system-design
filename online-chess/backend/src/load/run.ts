/**
 * Load: many concurrent bot games across both gateways and both game services.
 * Registers 2×GAMES players, has them all seek at once (half through each
 * gateway), plays every game to the end over WebSockets, and reports move-ack
 * latency percentiles, how games spread across writers and gateways, and any
 * double pairing (there must be none).
 *
 *   GAMES=40 MAX_PLIES=80 GATEWAYS=http://localhost:3000,http://localhost:3001 npm run load
 * @module load/run
 */
import { autoplay, ChessClient, percentile, register, api } from '../bot/client.js'

const gateways = (process.env.GATEWAYS || 'http://localhost:3000,http://localhost:3001').split(',')
const games = Number(process.env.GAMES || 20)
const maxPlies = Number(process.env.MAX_PLIES || 80)
const thinkMin = Number(process.env.THINK_MIN_MS || 20)
const thinkMax = Number(process.env.THINK_MAX_MS || 120)
const timeControl = process.env.TIME_CONTROL || '3+2'
const run = Date.now().toString(36)
const wsUrl = (http: string) => http.replace(/^http/, 'ws') + '/ws'

async function main() {
  const started = Date.now()
  console.log(`load: ${games} games, ${games * 2} players, ${gateways.length} gateways, max ${maxPlies} plies, ${timeControl}`)
  const players = await Promise.all(
    Array.from({ length: games * 2 }, async (_, i) => {
      const gw = gateways[i % gateways.length]
      const username = `load-${run}-${i}`
      const cookie = await register(gw, username)
      const me = await api(gw, cookie, 'GET', '/api/v1/auth/me')
      return { i, gw, username, cookie, userId: me.json.user.id as string }
    }),
  )
  // Everyone seeks at the same moment.
  await Promise.all(players.map((p) => api(p.gw, p.cookie, 'POST', '/api/v1/seeks', { timeControl })))
  const gameOf = new Map<string, string>()
  const deadline = Date.now() + 60_000
  while (gameOf.size < players.length && Date.now() < deadline) {
    await Promise.all(
      players.filter((p) => !gameOf.has(p.userId)).map(async (p) => {
        const r = await api(p.gw, p.cookie, 'GET', '/api/v1/seeks/mine')
        if (r.json.ticket?.status === 'matched') gameOf.set(p.userId, r.json.ticket.gameId)
      }),
    )
    if (gameOf.size < players.length) await new Promise((r) => setTimeout(r, 300))
  }
  const byGame = new Map<string, typeof players>()
  for (const p of players) {
    const g = gameOf.get(p.userId)
    if (g) byGame.set(g, [...(byGame.get(g) ?? []), p])
  }
  const doublePaired = [...byGame.values()].filter((ps) => ps.length !== 2).length
  console.log(`paired ${gameOf.size}/${players.length} players into ${byGame.size} games in ${Date.now() - started} ms; malformed pairings: ${doublePaired}`)

  // The two players of a game hold their sockets on different gateways.
  const socketGateway = (p: (typeof players)[number]) => gateways[(byGame.get(gameOf.get(p.userId)!) ?? []).indexOf(p) % gateways.length]
  const clients = await Promise.all(
    players.filter((p) => gameOf.has(p.userId)).map(async (p) => {
      const c = new ChessClient(p.username, wsUrl(socketGateway(p)), p.cookie, p.userId)
      await c.open()
      await c.join(gameOf.get(p.userId)!)
      return { p, c }
    }),
  )
  const playStart = Date.now()
  const results = await Promise.all(
    clients.map(({ p, c }) =>
      autoplay(c, gameOf.get(p.userId)!, { style: p.i % 3 === 0 ? 'greedy' : 'random', maxPlies, thinkMs: () => thinkMin + Math.random() * (thinkMax - thinkMin), deadlineMs: 600_000 }),
    ),
  )
  const latencies = results.flatMap((r) => r.latencies)
  const rejected = results.reduce((a, r) => a + r.rejected, 0)
  const writerGames = new Map<string, number>()
  const reasons = new Map<string, number>()
  let crossGateway = 0
  for (const [gameId, ps] of byGame) {
    const c = clients.find((x) => x.p.userId === ps[0].userId)!.c
    const g = c.games.get(gameId)!
    writerGames.set(g.writer ?? '?', (writerGames.get(g.writer ?? '?') ?? 0) + 1)
    reasons.set(g.endReason ?? g.status, (reasons.get(g.endReason ?? g.status) ?? 0) + 1)
    if (ps.length === 2 && socketGateway(ps[0]) !== socketGateway(ps[1])) crossGateway++
  }
  for (const { c } of clients) c.close()
  const secs = (Date.now() - playStart) / 1000
  console.log(`played ${latencies.length} moves in ${secs.toFixed(1)} s (${(latencies.length / secs).toFixed(0)} moves/s), rejected ${rejected}`)
  console.log(`move ack latency ms: p50 ${percentile(latencies, 50).toFixed(1)}  p90 ${percentile(latencies, 90).toFixed(1)}  p99 ${percentile(latencies, 99).toFixed(1)}  max ${Math.max(0, ...latencies).toFixed(1)}`)
  console.log(`games per writer: ${[...writerGames].map(([w, n]) => `${w}=${n}`).join('  ')}`)
  console.log(`games across two gateways: ${crossGateway}/${byGame.size}`)
  console.log(`endings: ${[...reasons].map(([r, n]) => `${r}=${n}`).join('  ')}`)
  if (doublePaired > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
