/**
 * The live game on screen, driven by the gateway socket. The server is the
 * authority: the board shows the last confirmed position plus at most one pending
 * move of ours. A pending move is resent with the same id after a reconnect, so a
 * drop never loses it and never applies it twice. A version gap (a missed event)
 * triggers a resync from the last ply we have.
 */
import { create } from 'zustand'
import { GameSocket, type ConnectionStatus } from '@/lib/socket'
import type { ClockView, Game, Move, ServerMessage } from '@/types'

interface Pending {
  moveId: string
  uci: string
  ply: number
}

export interface LiveState {
  gameId: string | null
  role: 'play' | 'watch'
  connection: ConnectionStatus
  attempt: number
  reconnects: number
  gateway: string | null
  rttMs: number | null
  lagCapMs: number
  game: Game | null
  moves: Move[]
  clock: ClockView | null
  clockAt: number
  pending: Pending | null
  spectators: number
  delayMs: number
  notice: string | null
  lastAck: { status: string; reason?: string; lagMs?: number; lagCreditMs?: number } | null
  start: (gameId: string, role: 'play' | 'watch', path: string) => void
  stop: () => void
  move: (uci: string) => void
  act: (type: 'resign' | 'offer_draw' | 'accept_draw' | 'decline_draw' | 'abort') => void
}

let socket: GameSocket | null = null
let connectedOnce = false

const initial = {
  gameId: null,
  role: 'play' as const,
  connection: 'connecting' as ConnectionStatus,
  attempt: 0,
  reconnects: 0,
  gateway: null,
  rttMs: null,
  lagCapMs: 300,
  game: null,
  moves: [],
  clock: null,
  clockAt: 0,
  pending: null,
  spectators: 0,
  delayMs: 0,
  notice: null,
  lastAck: null,
}

export const useLiveGame = create<LiveState>((set, get) => {
  const rejoin = (full = false) => {
    const s = get()
    if (!s.gameId) return
    socket?.send({ type: 'join', gameId: s.gameId, role: s.role, lastPly: full ? 0 : s.moves.length })
  }

  const onSync = (msg: Extract<ServerMessage, { type: 'sync' }>) => {
    const s = get()
    if (msg.sincePly > s.moves.length) return rejoin(true)
    const moves = s.moves.slice(0, msg.sincePly)
    for (const m of msg.moves) if (m.ply === moves.length + 1) moves.push(m)
    let pending = s.pending
    if (pending && moves.some((m) => m.moveId === pending!.moveId)) pending = null
    else if (pending && msg.game.status === 'active' && msg.game.ply === pending.ply) {
      // Reconnected with our move unconfirmed: resend it with the same id (applied at most once).
      socket?.send({ type: 'move', gameId: msg.gameId, moveId: pending.moveId, ply: pending.ply, uci: pending.uci, clientTs: Date.now() })
    } else pending = null
    set({ game: msg.game, moves, clock: msg.game.clock, clockAt: performance.now(), pending, delayMs: msg.delayMs ?? s.delayMs })
  }

  const onEvent = (ev: Extract<ServerMessage, { type: 'event' }>) => {
    const s = get()
    if (!s.game || ev.version <= s.game.version) return
    if (ev.version > s.game.version + 1) return rejoin()
    const moves = [...s.moves]
    if (ev.move && ev.move.ply === moves.length + 1) moves.push({ ...ev.move, serverTs: new Date(ev.serverTs).toISOString() })
    const game: Game = {
      ...s.game,
      fen: ev.fen,
      ply: ev.ply,
      version: ev.version,
      drawOffer: ev.drawOffer,
      clock: ev.clock,
      writerInstance: ev.writer ?? s.game.writerInstance,
    }
    if (ev.end) {
      game.status = ev.end.status
      game.result = ev.end.result
      game.endReason = ev.end.reason
      if (ev.end.ratingDiffs) {
        game.white = { ...game.white, ratingDiff: ev.end.ratingDiffs.white }
        game.black = { ...game.black, ratingDiff: ev.end.ratingDiffs.black }
      }
    }
    const pending = s.pending && ev.move?.moveId === s.pending.moveId ? null : s.pending
    const notice = ev.kind === 'writer' && s.moves.length > 0 ? `Game taken over by ${ev.writer}; ${Math.round(ev.outageCreditMs ?? 0)} ms of outage credited back` : s.notice
    set({ game, moves, clock: ev.clock, clockAt: performance.now(), pending, notice })
  }

  const onSpectate = (msg: Extract<ServerMessage, { type: 'spectate' }>) => {
    const s = get()
    if (!s.game) return
    const moves = [...s.moves]
    if (msg.move && msg.move.ply === moves.length + 1) moves.push(msg.move)
    const game: Game = { ...s.game, fen: msg.fen, ply: msg.ply, clock: msg.clock }
    if (msg.end) Object.assign(game, { status: msg.end.status, result: msg.end.result, endReason: msg.end.reason })
    set({ game, moves, clock: msg.clock, clockAt: performance.now() })
  }

  const onAck = (msg: Extract<ServerMessage, { type: 'ack' }>) => {
    const ok = msg.status === 'applied' || msg.status === 'duplicate' || msg.status === 'ok'
    set({ lastAck: { status: msg.status, reason: msg.reason, lagMs: msg.lagMs, lagCreditMs: msg.lagCreditMs } })
    if (ok) return
    if (msg.action === 'move') set({ pending: null })
    set({ notice: `${msg.action.replace('_', ' ')} not accepted: ${(msg.reason ?? msg.status).replace(/_/g, ' ')}` })
    rejoin()
  }

  const onMessage = (raw: { type: string } & Record<string, unknown>) => {
    const msg = raw as unknown as ServerMessage
    if ('gameId' in msg && msg.gameId && msg.gameId !== get().gameId) return
    switch (msg.type) {
      case 'hello':
        return set({ gateway: msg.gateway, lagCapMs: msg.lagCapMs })
      case 'ping':
        return set({ rttMs: msg.rttMs })
      case 'sync':
        return onSync(msg)
      case 'event':
        return onEvent(msg)
      case 'spectate':
        return onSpectate(msg)
      case 'ack':
        return onAck(msg)
      case 'spectators':
        return set({ spectators: msg.count })
      case 'resync':
        return rejoin()
      case 'error':
        return set({ notice: msg.message })
    }
  }

  return {
    ...initial,
    start(gameId, role, path) {
      socket?.close()
      connectedOnce = false
      set({ ...initial, gameId, role })
      socket = new GameSocket(path, {
        onMessage,
        onStatus: (connection, attempt) => set({ connection, attempt }),
        onOpen: () => {
          if (connectedOnce) set((s) => ({ reconnects: s.reconnects + 1 }))
          connectedOnce = true
          rejoin()
        },
      })
      socket.connect()
    },
    stop() {
      socket?.close()
      socket = null
      set({ ...initial })
    },
    move(uci) {
      const s = get()
      if (s.role !== 'play' || !s.game || s.game.status !== 'active' || s.pending) return
      const pending = { moveId: crypto.randomUUID(), uci, ply: s.moves.length }
      set({ pending, notice: null })
      // If the socket is down, the pending move is resent after the reconnect's sync.
      socket?.send({ type: 'move', gameId: s.gameId, moveId: pending.moveId, ply: pending.ply, uci, clientTs: Date.now() })
    },
    act(type) {
      const s = get()
      if (s.role !== 'play' || !s.gameId) return
      socket?.send({ type, gameId: s.gameId })
    },
  }
})
