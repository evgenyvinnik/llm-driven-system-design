import { describe, expect, it } from 'vitest'
import { PeerScores } from './penalties.js'

describe('peer penalties', () => {
  it('bans a source after enough distinct strikes', () => {
    const s = new PeerScores(3)
    expect(s.record({ source: 'h03', reporter: 'h01', chunk: 4 }).banned).toBe(false)
    expect(s.record({ source: 'h03', reporter: 'h02', chunk: 4 }).banned).toBe(false)
    const third = s.record({ source: 'h03', reporter: 'h01', chunk: 9 })
    expect(third).toMatchObject({ strikes: 3, banned: true, newlyBanned: true })
    expect(s.record({ source: 'h03', reporter: 'h04', chunk: 1 }).newlyBanned).toBe(false)
    expect(s.isBanned('h03')).toBe(true)
  })

  it('counts the same reporter and chunk once, so one host cannot ban a peer by repeating itself', () => {
    const s = new PeerScores(2)
    for (let i = 0; i < 10; i++) s.record({ source: 'h05', reporter: 'h06', chunk: 2 })
    expect(s.score('h05')).toMatchObject({ strikes: 1, banned: false })
  })

  it('never bans the origin', () => {
    const s = new PeerScores(1)
    expect(s.record({ source: 'origin', reporter: 'h01', chunk: 0 }).banned).toBe(false)
    expect(s.isBanned('origin')).toBe(false)
  })

  it('rebuilds bans from persisted strikes after a tracker restart', () => {
    const s = PeerScores.from(
      [
        { source: 'h07', reporter: 'h01', chunk: 1 },
        { source: 'h07', reporter: 'h02', chunk: 1 },
      ],
      2,
    )
    expect(s.isBanned('h07')).toBe(true)
  })
})
