import { Chess } from 'chess.js'
import { describe, expect, it } from 'vitest'
import { canCheckmate, categoryOf, parseUci, timeControlLabel, timeoutOutcome, TIME_CONTROLS } from './rules.js'

describe('rules', () => {
  it('a lone king or a king with one minor piece cannot win on time', () => {
    expect(canCheckmate(new Chess('8/8/3k4/8/8/2n5/8/R3K3 w - - 0 1'), 'black')).toBe(false)
    expect(canCheckmate(new Chess('8/8/3k4/8/8/2b5/8/R3K3 w - - 0 1'), 'black')).toBe(false)
    expect(canCheckmate(new Chess('8/8/3k4/8/8/8/8/R3K3 w - - 0 1'), 'black')).toBe(false)
    expect(canCheckmate(new Chess('8/8/3k4/8/8/1nn5/8/R3K3 w - - 0 1'), 'black')).toBe(true)
    expect(canCheckmate(new Chess('8/8/3k4/3p4/8/8/8/R3K3 w - - 0 1'), 'black')).toBe(true)
    expect(canCheckmate(new Chess('8/8/3k4/8/8/8/8/R3K3 w - - 0 1'), 'white')).toBe(true)
  })

  it('flag fall: loss if the opponent can mate, draw if not', () => {
    expect(timeoutOutcome(new Chess('8/8/3k4/8/8/2n5/8/R3K3 w - - 0 1'), 'white')).toEqual({ status: 'finished', result: '1/2-1/2', reason: 'timeout_vs_insufficient_material' })
    expect(timeoutOutcome(new Chess('8/8/3k4/8/8/2n5/8/R3K3 w - - 0 1'), 'black')).toEqual({ status: 'finished', result: '1-0', reason: 'timeout' })
  })

  it('time-control categories follow base + 40 × increment', () => {
    expect(TIME_CONTROLS.map((t) => [t.id, t.category])).toEqual([
      ['1+0', 'bullet'],
      ['3+2', 'blitz'],
      ['5+3', 'blitz'],
      ['10+5', 'rapid'],
      ['30+0', 'classical'],
    ])
    expect(categoryOf(30_000, 0)).toBe('bullet')
    expect(timeControlLabel(30_000, 0)).toBe('0.5+0')
  })

  it('parses UCI including promotions', () => {
    expect(parseUci('e7e8q')).toEqual({ from: 'e7', to: 'e8', promotion: 'q' })
    expect(parseUci('e2e4')).toEqual({ from: 'e2', to: 'e4', promotion: undefined })
    expect(parseUci('e9e4')).toBeNull()
    expect(parseUci('Nf3')).toBeNull()
  })
})
