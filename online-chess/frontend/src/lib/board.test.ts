import { describe, expect, it } from 'vitest'
import { applyUci, checkedKingSquare, parseTypedMove, squareToXY, uciFor, xyToSquare } from './board'
import { displayClock, formatClock, resultSentence } from './format'

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

describe('board helpers', () => {
  it('maps squares both ways for either orientation', () => {
    expect(squareToXY('a1', 'white')).toEqual({ col: 0, row: 7 })
    expect(squareToXY('a1', 'black')).toEqual({ col: 7, row: 0 })
    expect(xyToSquare(4, 6, 'white')).toBe('e2')
    expect(xyToSquare(3, 1, 'black')).toBe('e2')
    expect(xyToSquare(8, 0, 'white')).toBeNull()
  })

  it('builds UCI from a drag, promoting to the chosen piece', () => {
    expect(uciFor(START, 'e2', 'e4')).toBe('e2e4')
    expect(uciFor(START, 'e2', 'e5')).toBeNull()
    expect(uciFor('8/4P3/8/8/8/8/k7/4K3 w - - 0 1', 'e7', 'e8', 'n')).toBe('e7e8n')
  })

  it('accepts typed SAN and UCI', () => {
    expect(parseTypedMove(START, 'Nf3')).toBe('g1f3')
    expect(parseTypedMove(START, 'e2e4')).toBe('e2e4')
    expect(parseTypedMove(START, 'Ke2')).toBeNull()
  })

  it('applies a pending move for display and finds a checked king', () => {
    expect(applyUci(START, 'e2e4').split(' ')[1]).toBe('b')
    expect(checkedKingSquare('4k3/8/8/8/8/8/8/4RK2 b - - 0 1')).toBe('e8')
  })
})

describe('clock display', () => {
  it('interpolates only the running side, from when the update arrived', () => {
    expect(displayClock({ whiteMs: 10_000, blackMs: 9_000, running: 'white' }, 1_000, 3_500)).toEqual({ white: 7_500, black: 9_000 })
    expect(formatClock(65_000)).toBe('1:05')
    expect(formatClock(8_349)).toBe('8.3')
    expect(formatClock(-5)).toBe('0.0')
  })

  it('describes results', () => {
    expect(resultSentence('1/2-1/2', 'timeout_vs_insufficient_material', 'A', 'B')).toMatch(/cannot checkmate/)
    expect(resultSentence('0-1', 'timeout', 'A', 'B')).toBe('B wins by time')
  })
})
