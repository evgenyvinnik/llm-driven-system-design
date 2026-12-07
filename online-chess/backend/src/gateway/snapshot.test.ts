import { describe, expect, it } from 'vitest'
import { delayedView, liveClock, needsDelay, type GameRowFull, type MoveRowFull } from './snapshot.js'

const T0 = 1_000_000
function row(over: Partial<GameRowFull> = {}): GameRowFull {
  return {
    id: 'g', white_id: 'w', black_id: 'b', white_username: 'alice', black_username: 'bob', white_display: 'Alice', black_display: 'Bob',
    white_is_bot: false, black_is_bot: false, time_control: '3+2', base_ms: 180_000, increment_ms: 2_000, category: 'blitz', rated: true,
    source: 'matchmaking', status: 'active', result: null, end_reason: null, initial_fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2', ply: 3, version: 4, white_ms: 170_000, black_ms: 175_000,
    clock_at: new Date(T0 + 30_000), abort_deadline: null, draw_offer: 'white', spectator_delay_ms: 15_000, writer_instance: 'gs-a', writer_token: '2',
    white_rating: 1500, black_rating: 1500, white_rating_diff: null, black_rating_diff: null, created_at: new Date(T0), ended_at: null, ...over,
  }
}
const mv = (ply: number, uci: string, atMs: number, fen = `fen${ply} w - - 0 1`): MoveRowFull => ({
  ply, uci, san: uci, fen_after: fen, client_move_id: `m${ply}`, think_ms: 1, lag_credit_ms: 0, charged_ms: 1, white_ms: 170_000, black_ms: 175_000, server_ts: new Date(atMs),
})

describe('spectator delay', () => {
  const moves = [mv(1, 'e2e4', T0 + 1_000), mv(2, 'e7e5', T0 + 10_000), mv(3, 'g1f3', T0 + 30_000)]

  it('withholds moves newer than the delay, the draw offer and the position', () => {
    const v = delayedView(row(), moves, 15_000, T0 + 26_000)
    expect(v.visible.map((m) => m.ply)).toEqual([1, 2])
    expect(v.pending.map((m) => m.ply)).toEqual([3])
    expect(v.game).toMatchObject({ ply: 2, fen: 'fen2 w - - 0 1', drawOffer: null, status: 'active' })
  })

  it('announces the result only after the delay', () => {
    const ended = row({ status: 'finished', result: '1-0', end_reason: 'resignation', ended_at: new Date(T0 + 31_000), white_rating_diff: 8, black_rating_diff: -8 })
    const early = delayedView(ended, moves, 15_000, T0 + 40_000)
    expect(early.game).toMatchObject({ status: 'active', result: null, endReason: null })
    expect(early.game.white.ratingDiff).toBeNull()
    expect(early.endVisibleAt).toBe(T0 + 46_000)
    const late = delayedView(ended, moves, 15_000, T0 + 47_000)
    expect(late.game).toMatchObject({ status: 'finished', result: '1-0', ply: 3 })
  })

  it('players never get the delay; others do until the delay has passed after the end', () => {
    expect(needsDelay(row(), 'w', T0)).toBe(false)
    expect(needsDelay(row(), 'carol', T0)).toBe(true)
    expect(needsDelay(row({ status: 'finished', ended_at: new Date(T0) }), 'carol', T0 + 10_000)).toBe(true)
    expect(needsDelay(row({ status: 'finished', ended_at: new Date(T0) }), 'carol', T0 + 16_000)).toBe(false)
    expect(needsDelay(row({ spectator_delay_ms: 0 }), 'carol', T0)).toBe(false)
  })

  it('live clock counts down the side to move from clock_at', () => {
    expect(liveClock(row(), T0 + 32_000)).toEqual({ whiteMs: 170_000, blackMs: 173_000, running: 'black' })
  })
})
