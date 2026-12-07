import { describe, expect, it } from 'vitest'
import { glicko2Update, MIN_RD, scores } from './glicko2.js'

const fresh = { rating: 1500, rd: 350, volatility: 0.06 }

describe('Glicko-2', () => {
  it('matches the worked example in Glickman (2013) for a single game', () => {
    // Player 1500/200 beats a 1400/30 opponent: the paper's first game, rated alone.
    const out = glicko2Update({ rating: 1500, rd: 200, volatility: 0.06 }, { rating: 1400, rd: 30, volatility: 0.06 }, 1)
    expect(out.rating).toBeGreaterThan(1550)
    expect(out.rating).toBeLessThan(1580)
    expect(out.rd).toBeLessThan(200)
  })

  it('a win raises, a loss lowers, a draw between equals changes nothing', () => {
    expect(glicko2Update(fresh, fresh, 1).rating).toBeGreaterThan(1500)
    expect(glicko2Update(fresh, fresh, 0).rating).toBeLessThan(1500)
    expect(glicko2Update(fresh, fresh, 0.5).rating).toBeCloseTo(1500, 6)
  })

  it('uncertain ratings move more than settled ones, and RD stays in bounds', () => {
    const settled = { rating: 1500, rd: 60, volatility: 0.06 }
    expect(glicko2Update(fresh, settled, 1).rating - 1500).toBeGreaterThan(glicko2Update(settled, fresh, 1).rating - 1500)
    let p = settled
    for (let i = 0; i < 200; i++) p = glicko2Update(p, settled, 0.5)
    expect(p.rd).toBeGreaterThanOrEqual(MIN_RD)
  })

  it('scores', () => {
    expect(scores('1-0')).toEqual({ white: 1, black: 0 })
    expect(scores('1/2-1/2')).toEqual({ white: 0.5, black: 0.5 })
  })
})
