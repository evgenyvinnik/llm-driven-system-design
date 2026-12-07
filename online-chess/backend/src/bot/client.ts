/**
 * A scripted chess client that speaks the same protocol as the browser: HTTP
 * sign-in for a session cookie, then a WebSocket to a gateway. Used by the load
 * script, the demo script and the live end-to-end run. It keeps a local replica
 * of each joined game (built only from server snapshots and events) and answers
 * the gateway's pings, so its lag is measured like a person's.
 * @module bot/client
 */
import { randomUUID } from 'node:crypto'
import { Chess } from 'chess.js'
import WebSocket from 'ws'
import { chooseMove, type BotStyle } from '../game/bot-policy.js'
import { parseUci } from '../game/rules.js'
import type { ClockView, Color, GameEvent } from '../game/types.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

export async function api(base: string, cookie: string | null, method: string, path: string, body?: unknown): Promise<{ status: number; json: any; cookie: string | null }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const set = res.headers.get('set-cookie')
  const json = await res.json().catch(() => null)
  return { status: res.status, json, cookie: set ? set.split(';')[0] : cookie }
}

export async function login(base: string, username: string, password = 'password123'): Promise<string> {
  const r = await api(base, null, 'POST', '/api/v1/auth/login', { username, password })
  if (r.status !== 200 || !r.cookie) throw new Error(`login ${username} failed: ${r.status} ${JSON.stringify(r.json)}`)
  return r.cookie
}

export async function register(base: string, username: string, password = 'password123'): Promise<string> {
  const r = await api(base, null, 'POST', '/api/v1/auth/register', { username, password })
  if (r.status === 409) return login(base, username, password)
  if (r.status !== 201 || !r.cookie) throw new Error(`register ${username} failed: ${r.status} ${JSON.stringify(r.json)}`)
  return r.cookie
}

export interface LocalGame {
  gameId: string
  role: 'play' | 'watch'
  color: Color | null
  initialFen: string
  chess: Chess
  moves: { ply: number; uci: string; san: string; moveId: string; lagCreditMs: number; chargedMs: number; whiteMs: number; blackMs: number }[]
  version: number
  status: string
  result: string | null
  endReason: string | null
  clock: ClockView | null
  drawOffer: Color | null
  ends: number
  gaps: number
  writer: string | null
}

type Msg = Record<string, any>

export class ChessClient {
  ws!: WebSocket
  readonly log: Msg[] = []
  readonly games = new Map<string, LocalGame>()
  gateway: string | null = null
  rttMs: number | null = null
  private waiters: { pred: (m: Msg) => boolean; resolve: (m: Msg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = []
  private autoResync = true

  constructor(
    readonly name: string,
    private readonly wsUrl: string,
    private readonly cookie: string,
    readonly userId: string,
  ) {}

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl, { headers: { cookie: this.cookie } })
      this.ws.once('open', () => resolve())
      this.ws.once('error', reject)
      this.ws.on('message', (data) => this.onMessage(JSON.parse(data.toString())))
      this.ws.on('close', () => this.waiters.splice(0).forEach((w) => (clearTimeout(w.timer), w.reject(new Error(`${this.name}: socket closed`)))))
    })
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
  }

  close(): void {
    this.autoResync = false
    this.ws?.close()
  }

  raw(obj: unknown): void {
    this.ws.send(JSON.stringify(obj))
  }

  waitFor(pred: (m: Msg) => boolean, timeoutMs = 10_000, label = 'message'): Promise<Msg> {
    const found = this.log.find(pred)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer)
        reject(new Error(`${this.name}: timed out waiting for ${label}`))
      }, timeoutMs)
      this.waiters.push({ pred, resolve, reject, timer })
    })
  }

  /** Waits for a message that arrives after this call (ignores the log). */
  next(pred: (m: Msg) => boolean, timeoutMs = 10_000, label = 'message'): Promise<Msg> {
    const mark = this.log.length
    return this.waitFor((m) => this.log.indexOf(m) >= mark && pred(m), timeoutMs, label)
  }

  private onMessage(m: Msg): void {
    this.log.push(m)
    if (this.log.length > 5000) this.log.splice(0, 1000)
    if (m.type === 'ping') {
      this.rttMs = m.rttMs
      this.raw({ type: 'pong', t: m.t })
    } else if (m.type === 'hello') this.gateway = m.gateway
    else if (m.type === 'sync') this.applySync(m)
    else if (m.type === 'event') this.applyEvent(m as GameEvent)
    else if (m.type === 'resync') for (const g of this.games.values()) this.raw({ type: 'join', gameId: g.gameId, role: g.role, lastPly: g.moves.length })
    for (const w of [...this.waiters]) {
      if (w.pred(m)) {
        clearTimeout(w.timer)
        this.waiters = this.waiters.filter((x) => x !== w)
        w.resolve(m)
      }
    }
  }

  private applySync(m: Msg): void {
    const g0 = m.game
    let g = this.games.get(m.gameId)
    if (!g || m.sincePly === 0) {
      g = {
        gameId: m.gameId,
        role: m.role,
        color: g0.white.id === this.userId ? 'white' : g0.black.id === this.userId ? 'black' : null,
        initialFen: g0.initialFen,
        chess: new Chess(g0.initialFen),
        moves: [],
        version: 0,
        status: 'active',
        result: null,
        endReason: null,
        clock: null,
        drawOffer: null,
        ends: 0,
        gaps: 0,
        writer: null,
      }
      this.games.set(m.gameId, g)
    }
    for (const mv of m.moves as any[]) this.appendMove(g, mv)
    g.version = g0.version
    g.status = g0.status
    g.result = g0.result
    g.endReason = g0.endReason
    g.clock = g0.clock
    g.drawOffer = g0.drawOffer
    g.writer = g0.writerInstance
  }

  private appendMove(g: LocalGame, mv: any): void {
    if (mv.ply <= g.moves.length) return
    if (mv.ply !== g.moves.length + 1) throw new Error(`${this.name}: gap in ${g.gameId}: have ${g.moves.length}, got ply ${mv.ply}`)
    g.chess.move(parseUci(mv.uci)!)
    g.moves.push({ ply: mv.ply, uci: mv.uci, san: mv.san, moveId: mv.moveId, lagCreditMs: mv.lagCreditMs, chargedMs: mv.chargedMs, whiteMs: mv.whiteMs, blackMs: mv.blackMs })
  }

  private applyEvent(ev: GameEvent): void {
    const g = this.games.get(ev.gameId)
    if (!g || ev.version <= g.version) return
    if (ev.version > g.version + 1) {
      // A missed event: ask for a snapshot from our last ply instead of guessing.
      g.gaps++
      if (this.autoResync) this.raw({ type: 'join', gameId: g.gameId, role: g.role, lastPly: g.moves.length })
      return
    }
    if (ev.move) this.appendMove(g, ev.move)
    g.version = ev.version
    g.clock = ev.clock
    g.drawOffer = ev.drawOffer
    if (ev.writer) g.writer = ev.writer
    if (ev.end) {
      g.status = ev.end.status
      g.result = ev.end.result
      g.endReason = ev.end.reason
      g.ends++
    }
  }

  async join(gameId: string, role: 'play' | 'watch' = 'play', lastPly?: number): Promise<Msg> {
    const wait = this.next((m) => (m.type === 'sync' || m.type === 'error') && m.gameId === gameId, 10_000, `sync ${gameId}`)
    this.raw({ type: 'join', gameId, role, lastPly: lastPly ?? this.games.get(gameId)?.moves.length ?? 0 })
    const m = await wait
    if (m.type === 'error') throw new Error(`${this.name}: join failed: ${m.code}`)
    return m
  }

  /** Sends a move and resolves with its ack. ply defaults to the local replica's. */
  async move(gameId: string, uci: string, opts: { moveId?: string; ply?: number; timeoutMs?: number } = {}): Promise<Msg & { latencyMs: number }> {
    const moveId = opts.moveId ?? randomUUID()
    const ply = opts.ply ?? this.games.get(gameId)?.moves.length ?? 0
    const started = performance.now()
    const wait = this.next((m) => m.type === 'ack' && m.moveId === moveId, opts.timeoutMs ?? 20_000, `ack ${moveId}`)
    this.raw({ type: 'move', gameId, moveId, ply, uci, clientTs: Date.now() })
    const ack = await wait
    return { ...ack, latencyMs: performance.now() - started }
  }

  async action(gameId: string, type: 'resign' | 'offer_draw' | 'accept_draw' | 'decline_draw' | 'abort', timeoutMs = 20_000): Promise<Msg> {
    const wait = this.next((m) => m.type === 'ack' && m.gameId === gameId && m.action === type, timeoutMs, `ack ${type}`)
    this.raw({ type, gameId })
    return wait
  }

  myTurn(gameId: string): boolean {
    const g = this.games.get(gameId)
    return !!g && g.status === 'active' && g.color === (g.chess.turn() === 'w' ? 'white' : 'black')
  }

  pickMove(gameId: string, style: BotStyle = 'random'): string | null {
    const g = this.games.get(gameId)
    return g ? chooseMove(g.chess, style) : null
  }
}

/** Plays one side until the game ends or maxPlies is reached (then resigns). Returns ack latencies. */
export async function autoplay(
  c: ChessClient,
  gameId: string,
  opts: { style?: BotStyle; thinkMs?: () => number; maxPlies?: number; deadlineMs?: number } = {},
): Promise<{ latencies: number[]; rejected: number; writers: Set<string> }> {
  const latencies: number[] = []
  const writers = new Set<string>()
  let rejected = 0
  const deadline = Date.now() + (opts.deadlineMs ?? 300_000)
  for (;;) {
    const g = c.games.get(gameId)
    if (!g) throw new Error('not joined')
    if (g.status !== 'active') break
    if (Date.now() > deadline) throw new Error(`${c.name}: autoplay deadline in ${gameId}`)
    if (g.moves.length >= (opts.maxPlies ?? 400)) {
      if (c.myTurn(gameId)) await c.action(gameId, 'resign')
      await c.waitFor(() => c.games.get(gameId)!.status !== 'active', 20_000, 'end').catch(() => undefined)
      break
    }
    if (!c.myTurn(gameId)) {
      await c.next((m) => m.gameId === gameId && (m.type === 'event' || m.type === 'sync'), 30_000, 'opponent move').catch(() => undefined)
      continue
    }
    const think = opts.thinkMs?.() ?? 0
    if (think > 0) await new Promise((r) => setTimeout(r, think))
    const uci = c.pickMove(gameId, opts.style ?? 'random')
    if (!uci) break
    const ack = await c.move(gameId, uci)
    if (ack.writer) writers.add(ack.writer)
    if (ack.status === 'applied' || ack.status === 'duplicate') {
      latencies.push(ack.latencyMs)
      // Wait until our own move is in the replica (the event), so the next decision sees it.
      await c.waitFor(() => (c.games.get(gameId)?.moves.length ?? 0) >= ack.ply || c.games.get(gameId)?.status !== 'active', 10_000, 'own move event').catch(() => c.join(gameId))
    } else {
      rejected++
      await c.join(gameId)
    }
  }
  return { latencies, rejected, writers }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}
