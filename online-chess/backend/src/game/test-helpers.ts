/**
 * Test helpers: an engine state at a given position, with no I/O.
 * @module game/test-helpers
 */
import { Chess } from 'chess.js'
import type { EngineState } from './engine.js'
import { replay, START_FEN } from './rules.js'

export function stateFor(opts: Partial<EngineState> & { ucis?: string[]; fen?: string } = {}): { state: EngineState; chess: Chess } {
  const chess = opts.ucis ? replay(opts.fen ?? START_FEN, opts.ucis) : new Chess(opts.fen ?? START_FEN)
  const ply = opts.ucis?.length ?? 0
  const state: EngineState = {
    gameId: 'g_test',
    whiteId: 'w',
    blackId: 'b',
    ply,
    version: ply,
    status: 'active',
    result: null,
    endReason: null,
    whiteMs: 60_000,
    blackMs: 60_000,
    turnStartMono: 0,
    incrementMs: 0,
    drawOffer: null,
    abortDeadlineWall: ply < 2 ? 30_000 : null,
    abortWindowMs: 30_000,
    appliedMoveIds: new Map(),
    ...opts,
  }
  return { state, chess }
}
