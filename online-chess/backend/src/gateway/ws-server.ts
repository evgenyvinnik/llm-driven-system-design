/**
 * The gateway's WebSocket endpoint. Gateways hold connections; game services hold
 * games. A gateway authenticates the socket once, at upgrade, from the session
 * cookie: every command it forwards carries that session's user id, and any user
 * id the client puts in a message is dropped by the schema.
 *
 * Per socket it measures round-trip time (app-level ping/pong) and forwards half
 * of it as `lagMs` with each move. Chaos hooks: artificial latency per user (both
 * directions, order preserved) and server-side socket drops.
 * @module gateway/ws-server
 */
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Redis } from 'ioredis'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'
import { config } from '../shared/config.js'
import { userFromUpgrade, type SessionUser } from '../shared/auth.js'
import { channels, keys, newSubscriber } from '../shared/redis.js'
import { logger } from '../shared/logger.js'
import { commandRoundTrip, sockets } from '../shared/metrics.js'
import type { ClientCommand } from '../game/types.js'
import { Fanout, type ClientConn, type GameEntry } from './fanout.js'
import type { CommandRouter } from './router.js'
import { delayedView, fetchGame, fetchMoves, isParticipant, sideToMoveOf, toGameDto, toMoveDto } from './snapshot.js'

const gameId = z.string().min(1).max(64)
const simple = (t: 'resign' | 'offer_draw' | 'accept_draw' | 'decline_draw' | 'abort') => z.object({ type: z.literal(t), gameId })
/** Unknown fields (a forged `userId`, for instance) are stripped here. */
export const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('join'), gameId, role: z.enum(['play', 'watch']), lastPly: z.number().int().min(0).optional() }),
  z.object({ type: z.literal('leave'), gameId }),
  z.object({ type: z.literal('move'), gameId, moveId: z.string().min(1).max(80), ply: z.number().int().min(0), uci: z.string().min(4).max(5), clientTs: z.number().optional() }),
  simple('resign'),
  simple('offer_draw'),
  simple('accept_draw'),
  simple('decline_draw'),
  simple('abort'),
  z.object({ type: z.literal('pong'), t: z.number() }),
])
type ClientMessage = z.infer<typeof clientMessage>

interface Conn extends ClientConn {
  ws: WebSocket
  rttMs: number | null
  latencyMs: number
  lastOutAt: number
  lastInAt: number
  chains: Map<string, Promise<unknown>>
}

/** Browsers send Origin; a cross-site page must not ride the session cookie into a socket. */
function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  if (!origin) return true // non-browser clients (bots, load script)
  const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean)
  if (allowed.length > 0) return allowed.includes(origin)
  try {
    const host = new URL(origin).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === 'host.docker.internal'
  } catch {
    return false
  }
}

export class GatewaySockets {
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 })
  readonly fanout: Fanout
  private readonly conns = new Set<Conn>()
  private readonly control: Redis
  private timers: NodeJS.Timeout[] = []

  constructor(
    private readonly redis: Redis,
    private readonly router: CommandRouter,
  ) {
    this.fanout = new Fanout(newSubscriber(), redis, config.gatewayName)
    this.control = newSubscriber()
    this.control.subscribe(channels.control).catch(() => undefined)
    this.control.on('message', (_ch: string, raw: string) => this.onControl(raw))
  }

  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.upgrade(req, socket, head)
    })
    this.fanout.startCounts()
    this.timers.push(setInterval(() => this.pingAll(), config.gateway.pingMs))
    this.timers.push(setInterval(() => void this.refreshLatency().catch(() => undefined), 1000))
    this.timers.push(setInterval(() => void this.redis.set(keys.gatewayLive(config.gatewayName), String(this.conns.size), 'PX', 5000).catch(() => undefined), 2000))
  }

  private async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`)
      socket.destroy()
    }
    if (!req.url?.startsWith('/ws')) return reject(404, 'Not Found')
    if (!originAllowed(req)) return reject(403, 'Forbidden')
    const user = await userFromUpgrade(req).catch(() => null)
    if (!user) return reject(401, 'Unauthorized')
    this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, user))
  }

  private onConnection(ws: WebSocket, user: SessionUser) {
    const conn: Conn = {
      id: randomUUID(),
      ws,
      user: { id: user.id, username: user.username },
      games: new Map(),
      rttMs: null,
      latencyMs: 0,
      lastOutAt: 0,
      lastInAt: 0,
      chains: new Map(),
      send: (msg) => this.send(conn, msg),
    }
    this.conns.add(conn)
    sockets.set(this.conns.size)
    void this.redis.get(keys.chaosLatency(user.id)).then((v) => (conn.latencyMs = Number(v) || 0)).catch(() => undefined)
    conn.send({ type: 'hello', gateway: config.gatewayName, user: conn.user, lagCapMs: config.clock.lagCapMs })
    conn.send({ type: 'ping', t: Date.now(), rttMs: null })
    ws.on('message', (data) => this.receive(conn, data.toString()))
    ws.on('close', () => {
      this.conns.delete(conn)
      sockets.set(this.conns.size)
      this.fanout.removeClient(conn)
    })
    ws.on('error', () => undefined)
  }

  /** Outbound, with the per-user artificial latency; delivery order is preserved. */
  private send(conn: Conn, msg: unknown) {
    const payload = JSON.stringify(msg)
    const write = () => conn.ws.readyState === conn.ws.OPEN && conn.ws.send(payload)
    if (conn.latencyMs <= 0 && conn.lastOutAt <= Date.now()) return void write()
    const at = Math.max(Date.now() + conn.latencyMs, conn.lastOutAt)
    conn.lastOutAt = at
    setTimeout(write, at - Date.now())
  }

  private receive(conn: Conn, raw: string) {
    if (conn.latencyMs <= 0 && conn.lastInAt <= Date.now()) return void this.handle(conn, raw)
    const at = Math.max(Date.now() + conn.latencyMs, conn.lastInAt)
    conn.lastInAt = at
    setTimeout(() => void this.handle(conn, raw), at - Date.now())
  }

  private async handle(conn: Conn, raw: string) {
    let msg: ClientMessage
    try {
      msg = clientMessage.parse(JSON.parse(raw))
    } catch {
      return conn.send({ type: 'error', code: 'BAD_MESSAGE', message: 'Unrecognised message' })
    }
    try {
      switch (msg.type) {
        case 'pong': {
          const rtt = Math.max(0, Date.now() - msg.t)
          conn.rttMs = conn.rttMs === null ? rtt : Math.round(conn.rttMs * 0.5 + rtt * 0.5)
          return
        }
        case 'join':
          return await this.join(conn, msg.gameId, msg.role, msg.lastPly ?? 0)
        case 'leave':
          return this.fanout.remove(conn, msg.gameId)
        default:
          return await this.command(conn, msg)
      }
    } catch (err) {
      logger.error({ err, type: msg.type }, 'socket message failed')
      conn.send({ type: 'error', code: 'INTERNAL', message: 'Something failed on our side' })
    }
  }

  private async join(conn: Conn, id: string, role: 'play' | 'watch', lastPly: number) {
    const row = await fetchGame(id)
    if (!row) return conn.send({ type: 'error', gameId: id, code: 'NOT_FOUND', message: 'No such game' })
    if (role === 'play' && !isParticipant(row, conn.user.id)) {
      return conn.send({ type: 'error', gameId: id, code: 'NOT_A_PLAYER', message: 'Only the two players can join to play; watch instead' })
    }
    const old = conn.games.get(id)
    if (old) for (const t of old.timers) clearTimeout(t)
    const entry: GameEntry = { role, ready: false, buffer: [], delayMs: row.spectator_delay_ms, version: 0, maxPly: 0, endScheduled: false, timers: new Set() }
    conn.games.set(id, entry)
    // Subscribe first, then read: anything committed after the read is in the buffer.
    await this.fanout.add(conn, id)
    const fresh = (await fetchGame(id))!
    const now = Date.now()
    if (role === 'play') {
      const moves = await fetchMoves(id, lastPly)
      const game = toGameDto(fresh, now)
      entry.version = game.version
      conn.send({ type: 'sync', role, gameId: id, sincePly: lastPly, game, moves: moves.map((m) => toMoveDto(m, fresh.initial_fen)) })
    } else {
      const all = await fetchMoves(id, 0)
      const view = delayedView(fresh, all, entry.delayMs, now)
      entry.maxPly = all.length ? all[all.length - 1].ply : 0
      conn.send({ type: 'sync', role, gameId: id, sincePly: 0, game: view.game, moves: view.visible.map((m) => toMoveDto(m, fresh.initial_fen)), delayMs: entry.delayMs })
      for (const m of view.pending) {
        const dto = toMoveDto(m, fresh.initial_fen)
        const running = m.ply >= 2 ? sideToMoveOf(m.fen_after) : null
        this.fanout.schedule(conn, entry, { type: 'spectate', gameId: id, ply: m.ply, fen: m.fen_after, move: dto, clock: { whiteMs: m.white_ms, blackMs: m.black_ms, running } }, m.server_ts.getTime() + entry.delayMs)
      }
      if (view.endVisibleAt !== null || (fresh.status !== 'active' && view.game.status === 'active')) {
        entry.endScheduled = true
        const end = { status: fresh.status, result: fresh.result, reason: fresh.end_reason!, ratingDiffs: fresh.white_rating_diff === null ? null : { white: fresh.white_rating_diff, black: fresh.black_rating_diff ?? 0 } }
        this.fanout.schedule(conn, entry, { type: 'spectate', gameId: id, ply: fresh.ply, fen: fresh.fen, end, clock: { whiteMs: fresh.white_ms, blackMs: fresh.black_ms, running: null } }, view.endVisibleAt ?? now)
      } else if (fresh.status !== 'active') {
        entry.endScheduled = true
      }
    }
    entry.ready = true
    const buffered = entry.buffer
    entry.buffer = []
    for (const ev of buffered) this.fanout.deliver(conn, id, entry, ev)
  }

  private async command(conn: Conn, msg: Exclude<ClientMessage, { type: 'join' | 'leave' | 'pong' }>) {
    const entry = conn.games.get(msg.gameId)
    const ackBase = { type: 'ack', gameId: msg.gameId, action: msg.type, moveId: msg.type === 'move' ? msg.moveId : undefined }
    if (!entry || entry.role !== 'play') {
      // Spectators (and sockets that never joined as a player) can't act on a game.
      return conn.send({ ...ackBase, status: 'rejected', reason: 'not_joined_as_player' })
    }
    const lagMs = conn.rttMs === null ? undefined : Math.round(conn.rttMs / 2)
    const cmd: ClientCommand =
      msg.type === 'move'
        ? { type: 'move', userId: conn.user.id, moveId: msg.moveId, ply: msg.ply, uci: msg.uci, lagMs, clientTs: msg.clientTs }
        : { type: msg.type, userId: conn.user.id }
    // One command at a time per socket per game, so a player's own actions keep their order.
    const prev = conn.chains.get(msg.gameId) ?? Promise.resolve()
    const run = prev.then(async () => {
      const started = Date.now()
      const result = await this.router.send(msg.gameId, cmd)
      commandRoundTrip.observe({ type: cmd.type }, (Date.now() - started) / 1000)
      conn.send({ ...ackBase, ...result, lagMs })
    })
    conn.chains.set(msg.gameId, run.catch(() => undefined))
    await run
  }

  private pingAll() {
    const t = Date.now()
    for (const c of this.conns) c.send({ type: 'ping', t, rttMs: c.rttMs })
  }

  private async refreshLatency() {
    const list = [...this.conns]
    if (list.length === 0) return
    const values = await this.redis.mget(...list.map((c) => keys.chaosLatency(c.user.id)))
    list.forEach((c, i) => (c.latencyMs = Math.min(10_000, Number(values[i]) || 0)))
  }

  private onControl(raw: string) {
    try {
      const msg = JSON.parse(raw) as { type: string; userId?: string }
      if (msg.type === 'drop' && msg.userId) {
        for (const c of this.conns) if (c.user.id === msg.userId) c.ws.terminate()
      }
    } catch {
      /* ignore malformed control messages */
    }
  }

  socketCount(): number {
    return this.conns.size
  }

  close(): void {
    for (const t of this.timers) clearInterval(t)
    this.fanout.stop()
    for (const c of this.conns) c.ws.terminate()
  }
}
