import { beforeEach, describe, expect, it, vi } from 'vitest'

const sent: Record<string, unknown>[] = []
let handlers: { onMessage: (m: Record<string, unknown>) => void; onOpen: () => void; onStatus: (s: string, a: number) => void }
vi.mock('@/lib/socket', () => ({
  GameSocket: class {
    constructor(_path: string, h: typeof handlers) {
      handlers = h
    }
    connect() {}
    close() {}
    send(m: Record<string, unknown>) {
      sent.push(m)
      return true
    }
  },
}))
vi.stubGlobal('crypto', { randomUUID: () => 'move-1' })

const { useLiveGame } = await import('./live-game')

const game = (over: Record<string, unknown> = {}) => ({
  id: 'g1', white: { id: 'u_a' }, black: { id: 'u_b' }, status: 'active', result: null, endReason: null, initialFen: 'start',
  fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', ply: 0, version: 1, drawOffer: null, clock: { whiteMs: 1, blackMs: 1, running: null }, writerInstance: 'gs-a', ...over,
})
const mv = (ply: number, moveId: string) => ({ ply, uci: 'e2e4', san: 'e4', fen: 'x', color: 'white', moveId, thinkMs: 0, lagCreditMs: 0, chargedMs: 0, whiteMs: 1, blackMs: 1, serverTs: '' })

beforeEach(() => {
  sent.length = 0
  useLiveGame.getState().start('g1', 'play', '/ws')
  handlers.onOpen()
  handlers.onMessage({ type: 'sync', role: 'play', gameId: 'g1', sincePly: 0, game: game(), moves: [] })
})

describe('live game store', () => {
  it('joins from the last ply it has', () => {
    expect(sent[0]).toEqual({ type: 'join', gameId: 'g1', role: 'play', lastPly: 0 })
  })

  it('resends an unconfirmed move with the same id after a reconnect, and never duplicates it', () => {
    useLiveGame.getState().move('e2e4')
    expect(sent.at(-1)).toMatchObject({ type: 'move', moveId: 'move-1', ply: 0 })
    // The socket drops before the ack; on reconnect the snapshot still says ply 0.
    handlers.onOpen()
    expect(sent.at(-1)).toEqual({ type: 'join', gameId: 'g1', role: 'play', lastPly: 0 })
    handlers.onMessage({ type: 'sync', role: 'play', gameId: 'g1', sincePly: 0, game: game(), moves: [] })
    expect(sent.at(-1)).toMatchObject({ type: 'move', moveId: 'move-1', ply: 0 })
    // The move lands; a later snapshot containing it clears the pending move without a resend.
    const count = sent.length
    handlers.onMessage({ type: 'sync', role: 'play', gameId: 'g1', sincePly: 0, game: game({ ply: 1, version: 2 }), moves: [mv(1, 'move-1')] })
    expect(useLiveGame.getState().pending).toBeNull()
    expect(sent.length).toBe(count)
    expect(useLiveGame.getState().moves).toHaveLength(1)
  })

  it('a version gap triggers a resync from the last ply instead of guessing', () => {
    handlers.onMessage({ type: 'event', gameId: 'g1', version: 3, kind: 'move', fen: 'x', ply: 2, drawOffer: null, clock: { whiteMs: 1, blackMs: 1, running: null }, serverTs: 0 })
    expect(sent.at(-1)).toEqual({ type: 'join', gameId: 'g1', role: 'play', lastPly: 0 })
    expect(useLiveGame.getState().game!.version).toBe(1)
  })

  it('ignores events it already has and applies the next one', () => {
    handlers.onMessage({ type: 'event', gameId: 'g1', version: 1, kind: 'move', fen: 'x', ply: 1, drawOffer: null, clock: { whiteMs: 1, blackMs: 1, running: null }, serverTs: 0, move: mv(1, 'z') })
    expect(useLiveGame.getState().moves).toHaveLength(0)
    handlers.onMessage({ type: 'event', gameId: 'g1', version: 2, kind: 'move', fen: 'x', ply: 1, drawOffer: null, clock: { whiteMs: 1, blackMs: 1, running: 'black' }, serverTs: 0, move: mv(1, 'z') })
    expect(useLiveGame.getState().moves).toHaveLength(1)
  })
})
