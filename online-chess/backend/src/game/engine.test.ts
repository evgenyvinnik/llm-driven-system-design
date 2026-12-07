import { describe, expect, it } from 'vitest'
import { applyDecision, decide, liveClocks, type Decision } from './engine.js'
import { stateFor } from './test-helpers.js'
import type { Command } from './types.js'

const ctx = (nowMono: number, nowWall = 1_000) => ({ nowMono, nowWall, lagCapMs: 300 })
const OPENING = ['e2e4', 'e7e5'] // clocks run from ply 2

function run(opts: Parameters<typeof stateFor>[0], cmds: [Command, number][]) {
  const { state, chess } = stateFor(opts)
  const decisions: Decision[] = []
  for (const [cmd, at] of cmds) {
    const d = decide(state, chess, cmd, ctx(at))
    decisions.push(d)
    applyDecision(state, chess, d, at)
  }
  return { state, chess, decisions }
}

describe('move validation against the server position', () => {
  it('applies a legal move for the expected ply', () => {
    const { state, chess } = stateFor()
    const d = decide(state, chess, { type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' }, ctx(10))
    expect(d).toMatchObject({ kind: 'move', move: { ply: 1, san: 'e4', color: 'white' } })
    expect(chess.history()).toHaveLength(0) // deciding never mutates
  })

  it('rejects a move from a stale client (wrong expected ply) with the current state', () => {
    const { state, chess } = stateFor({ ucis: ['e2e4', 'e7e5', 'g1f3'] })
    const d = decide(state, chess, { type: 'move', userId: 'b', moveId: 'm', ply: 2, uci: 'b8c6' }, ctx(10))
    expect(d).toEqual({ kind: 'reject', reason: 'stale_ply' })
  })

  it('rejects illegal moves, moves out of turn and moves by non-players', () => {
    const { state, chess } = stateFor()
    expect(decide(state, chess, { type: 'move', userId: 'w', moveId: 'a', ply: 0, uci: 'e2e5' }, ctx(1))).toEqual({ kind: 'reject', reason: 'illegal_move' })
    expect(decide(state, chess, { type: 'move', userId: 'w', moveId: 'a', ply: 0, uci: 'zz' }, ctx(1))).toEqual({ kind: 'reject', reason: 'illegal_move' })
    expect(decide(state, chess, { type: 'move', userId: 'b', moveId: 'a', ply: 0, uci: 'e7e5' }, ctx(1))).toEqual({ kind: 'reject', reason: 'not_your_turn' })
    expect(decide(state, chess, { type: 'move', userId: 'carol', moveId: 'a', ply: 0, uci: 'e2e4' }, ctx(1))).toEqual({ kind: 'reject', reason: 'not_a_player' })
  })

  it('applies a retried move id at most once, even after the position moved on or the game ended', () => {
    const { state, decisions } = run({}, [
      [{ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' }, 1],
      [{ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' }, 2],
      [{ type: 'move', userId: 'b', moveId: 'm2', ply: 1, uci: 'e7e5' }, 3],
      [{ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' }, 4],
      [{ type: 'resign', userId: 'b' }, 5],
      [{ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' }, 6],
    ])
    expect(decisions.map((d) => d.kind)).toEqual(['move', 'duplicate', 'move', 'duplicate', 'end', 'duplicate'])
    expect(state.ply).toBe(2)
  })

  it("a move id reused by the other player is not treated as the first player's retry", () => {
    const { decisions } = run({}, [
      [{ type: 'move', userId: 'w', moveId: 'same', ply: 0, uci: 'e2e4' }, 1],
      [{ type: 'move', userId: 'b', moveId: 'same', ply: 1, uci: 'e7e5' }, 2],
    ])
    expect(decisions.map((d) => d.kind)).toEqual(['move', 'move'])
  })
})

describe('game endings from the position', () => {
  it('checkmate', () => {
    const { state } = run({}, [
      ['e2e4', 'w'], ['e7e5', 'b'], ['f1c4', 'w'], ['b8c6', 'b'], ['d1h5', 'w'], ['g8f6', 'b'], ['h5f7', 'w'],
    ].map(([uci, userId], i) => [{ type: 'move', userId, moveId: `m${i}`, ply: i, uci }, i * 10] as [Command, number]))
    expect(state).toMatchObject({ status: 'finished', result: '1-0', endReason: 'checkmate' })
  })

  it('threefold repetition (automatic draw)', () => {
    const ucis = ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8']
    const { state } = run({}, ucis.map((uci, i) => [{ type: 'move', userId: i % 2 ? 'b' : 'w', moveId: `m${i}`, ply: i, uci }, i] as [Command, number]))
    expect(state).toMatchObject({ status: 'finished', result: '1/2-1/2', endReason: 'threefold_repetition' })
  })

  it('fifty-move rule, stalemate and insufficient material', () => {
    const fifty = stateFor({ fen: '4k3/8/8/8/8/8/R7/4K3 w - - 99 70' })
    expect(decide(fifty.state, fifty.chess, { type: 'move', userId: 'w', moveId: 'x', ply: 0, uci: 'a2b2' }, ctx(1))).toMatchObject({ end: { reason: 'fifty_move_rule', result: '1/2-1/2' } })
    const stale = stateFor({ fen: 'k7/8/1Q6/8/8/8/8/7K w - - 0 1' })
    expect(decide(stale.state, stale.chess, { type: 'move', userId: 'w', moveId: 'x', ply: 0, uci: 'b6c7' }, ctx(1))).toMatchObject({ end: { reason: 'stalemate' } })
    const bare = stateFor({ fen: '8/8/4k3/3p4/8/2N5/8/4K3 w - - 0 50' })
    expect(decide(bare.state, bare.chess, { type: 'move', userId: 'w', moveId: 'x', ply: 0, uci: 'c3d5' }, ctx(1))).toMatchObject({ end: { reason: 'insufficient_material' } })
  })
})

describe('clocks inside the engine', () => {
  it('charges server-measured time minus capped lag credit, and adds the increment', () => {
    const { state, chess } = stateFor({ ucis: OPENING, incrementMs: 2_000, turnStartMono: 1_000 })
    const d = decide(state, chess, { type: 'move', userId: 'w', moveId: 'm', ply: 2, uci: 'g1f3', lagMs: 5_000 }, ctx(6_000))
    expect(d).toMatchObject({ kind: 'move', move: { thinkMs: 5_000, lagCreditMs: 300, chargedMs: 4_700, whiteMs: 60_000 - 4_700 + 2_000, blackMs: 60_000 } })
  })

  it('no clock runs before ply 2', () => {
    const { state, chess } = stateFor({ ucis: ['e2e4'], turnStartMono: 0, whiteMs: 1_000, blackMs: 1_000 })
    const d = decide(state, chess, { type: 'move', userId: 'b', moveId: 'm', ply: 1, uci: 'e7e5' }, ctx(20_000, 2_000))
    expect(d).toMatchObject({ kind: 'move', move: { chargedMs: 0, blackMs: 1_000 } })
    expect(liveClocks(state, chess, 99_999)).toEqual({ whiteMs: 1_000, blackMs: 1_000 })
  })

  it('a move that arrives after its flag fell is rejected and the game ends on time', () => {
    const { state, chess } = stateFor({ ucis: OPENING, whiteMs: 1_000, turnStartMono: 0 })
    const d = decide(state, chess, { type: 'move', userId: 'w', moveId: 'm', ply: 2, uci: 'g1f3' }, ctx(1_200))
    expect(d).toMatchObject({ kind: 'end', end: { reason: 'timeout', result: '0-1' }, clock: { whiteMs: 0 }, replyReject: 'flagged' })
  })

  it('lag credit can save a move that arrives just after the raw deadline (within the cap)', () => {
    const { state, chess } = stateFor({ ucis: OPENING, whiteMs: 1_000, turnStartMono: 0 })
    const d = decide(state, chess, { type: 'move', userId: 'w', moveId: 'm', ply: 2, uci: 'g1f3', lagMs: 250 }, ctx(1_200))
    expect(d).toMatchObject({ kind: 'move', move: { chargedMs: 950, lagCreditMs: 250, whiteMs: 50 } })
  })

  it('a flag against an opponent with insufficient material is a draw', () => {
    const { state, chess } = stateFor({ fen: '8/8/3k4/8/8/2n5/8/R3K3 w - - 0 60', ucis: ['a1a6', 'd6c5'], whiteMs: 500, turnStartMono: 0 })
    state.ply = 2
    const d = decide(state, chess, { type: 'tick' }, ctx(1_000))
    expect(d).toMatchObject({ kind: 'end', end: { reason: 'timeout_vs_insufficient_material', result: '1/2-1/2' } })
  })

  it('the tick is a no-op before the deadline', () => {
    const { state, chess } = stateFor({ ucis: OPENING, whiteMs: 1_000, turnStartMono: 0 })
    expect(decide(state, chess, { type: 'tick' }, ctx(1_250))).toEqual({ kind: 'noop' })
    expect(decide(state, chess, { type: 'tick' }, ctx(1_301))).toMatchObject({ kind: 'end', end: { reason: 'timeout' } })
  })
})

describe('simultaneous actions: one writer, one order', () => {
  const base = { ucis: OPENING, whiteMs: 1_000, turnStartMono: 0 }
  const move: Command = { type: 'move', userId: 'w', moveId: 'm', ply: 2, uci: 'g1f3' }
  const resign: Command = { type: 'resign', userId: 'b' }
  const tick: Command = { type: 'tick' }

  it('move, then resignation, then timer: the move counts and Black resigned', () => {
    const { state, decisions } = run(base, [[move, 900], [resign, 901], [tick, 1_400]])
    expect(decisions.map((d) => d.kind)).toEqual(['move', 'end', 'noop'])
    expect(state).toMatchObject({ result: '1-0', endReason: 'resignation', ply: 3 })
  })

  it('resignation first: the move that follows is rejected', () => {
    const { state, decisions } = run(base, [[resign, 900], [move, 901], [tick, 1_400]])
    expect(decisions.map((d) => d.kind)).toEqual(['end', 'reject', 'noop'])
    expect(state).toMatchObject({ result: '1-0', endReason: 'resignation', ply: 2 })
  })

  it('a resignation that arrives after White already flagged loses to the flag, even before the timer runs', () => {
    const { state, decisions } = run(base, [[resign, 1_350], [move, 1_351]])
    expect(decisions[0]).toMatchObject({ kind: 'end', end: { reason: 'timeout' }, replyReject: 'game_over' })
    expect(decisions[1]).toEqual({ kind: 'reject', reason: 'game_over' })
    expect(state).toMatchObject({ result: '0-1', endReason: 'timeout' })
  })

  it('every interleaving produces exactly one terminal decision', () => {
    const perms = [[move, resign, tick], [move, tick, resign], [resign, move, tick], [resign, tick, move], [tick, move, resign], [tick, resign, move]]
    for (const order of perms) {
      for (const at of [900, 1_299, 1_301]) {
        const { state, decisions } = run(base, order.map((c) => [c, at] as [Command, number]))
        const ends = decisions.filter((d) => d.kind === 'end' || (d.kind === 'move' && d.end)).length
        expect(ends).toBe(1)
        expect(state.status).toBe('finished')
      }
    }
  })
})

describe('draws and aborts', () => {
  it('offer, accept: draw by agreement; a move by the offered player declines', () => {
    const { state, decisions } = run({ ucis: OPENING, turnStartMono: 0 }, [
      [{ type: 'offer_draw', userId: 'w' }, 1],
      [{ type: 'move', userId: 'w', moveId: 'x', ply: 2, uci: 'g1f3' }, 2],
      [{ type: 'move', userId: 'b', moveId: 'y', ply: 3, uci: 'b8c6' }, 3],
      [{ type: 'accept_draw', userId: 'b' }, 4],
      [{ type: 'offer_draw', userId: 'b' }, 5],
      [{ type: 'offer_draw', userId: 'w' }, 6],
    ])
    expect(decisions.map((d) => d.kind)).toEqual(['draw_offer', 'move', 'move', 'reject', 'draw_offer', 'end'])
    expect(state).toMatchObject({ result: '1/2-1/2', endReason: 'agreement' })
  })

  it('abort is allowed only before ply 2; the abort deadline is a virtual event', () => {
    const early = run({}, [[{ type: 'abort', userId: 'b' }, 1]])
    expect(early.state).toMatchObject({ status: 'aborted', endReason: 'aborted', result: null })
    const late = run({ ucis: OPENING }, [[{ type: 'abort', userId: 'b' }, 1]])
    expect(late.decisions[0]).toEqual({ kind: 'reject', reason: 'too_late_to_abort' })
    const { state, chess } = stateFor({ abortDeadlineWall: 5_000 })
    expect(decide(state, chess, { type: 'move', userId: 'w', moveId: 'm', ply: 0, uci: 'e2e4' }, ctx(1, 5_001))).toMatchObject({ kind: 'end', end: { status: 'aborted' } })
  })

  it("white's first move gives black a fresh abort window", () => {
    const { state, chess } = stateFor()
    const d = decide(state, chess, { type: 'move', userId: 'w', moveId: 'm', ply: 0, uci: 'e2e4' }, ctx(1, 10_000))
    expect(d).toMatchObject({ kind: 'move', abortDeadlineWall: 40_000 })
  })
})
