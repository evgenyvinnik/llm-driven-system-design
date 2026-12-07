import { describe, expect, it } from 'vitest'
import { applyRatings } from './apply.js'

/** A fake database that models the one row that matters: the game's ratings_applied guard. */
function fakeDb() {
  const game = { status: 'finished', rated: true, ratings_applied: false, result: '1-0' }
  const ratings = new Map([
    ['w', { rating: 1500, rd: 200, volatility: 0.06 }],
    ['b', { rating: 1500, rd: 200, volatility: 0.06 }],
  ])
  const history: string[] = []
  const db = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('SET ratings_applied = TRUE')) {
        if (game.status !== 'finished' || !game.rated || game.ratings_applied) return { rowCount: 0, rows: [] }
        game.ratings_applied = true
        return { rowCount: 1, rows: [{ white_id: 'w', black_id: 'b', category: 'blitz', result: game.result }] }
      }
      if (sql.startsWith('SELECT user_id, rating')) return { rowCount: 2, rows: [...ratings].map(([user_id, r]) => ({ user_id, ...r })) }
      if (sql.startsWith('UPDATE ratings')) {
        ratings.set(params[0] as string, { rating: params[2] as number, rd: params[3] as number, volatility: params[4] as number })
      }
      if (sql.startsWith('INSERT INTO rating_history')) history.push(params[0] as string)
      return { rowCount: 1, rows: [] }
    },
  }
  return { db, game, ratings, history }
}

describe('applyRatings', () => {
  it('rates a finished game once; a retried finish changes nothing', async () => {
    const { db, ratings, history } = fakeDb()
    const first = await applyRatings(db as never, 'g')
    expect(first.applied).toBe(true)
    expect(first.diffs!.white).toBeGreaterThan(0)
    expect(first.diffs!.black).toBeLessThan(0)
    const after = ratings.get('w')!.rating
    const second = await applyRatings(db as never, 'g')
    expect(second).toEqual({ applied: false, diffs: null })
    expect(ratings.get('w')!.rating).toBe(after)
    expect(history).toEqual(['w', 'b'])
  })

  it('does not rate unrated or unfinished games', async () => {
    const { db, game } = fakeDb()
    game.rated = false
    expect((await applyRatings(db as never, 'g')).applied).toBe(false)
    game.rated = true
    game.status = 'aborted'
    expect((await applyRatings(db as never, 'g')).applied).toBe(false)
  })
})
