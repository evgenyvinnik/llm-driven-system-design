/**
 * Demo bots: no engine, just a legal move. 'random' picks uniformly; 'greedy'
 * mates if it can, otherwise takes the most valuable piece, otherwise gives check,
 * otherwise moves at random. Used by the house bot (played inside the writer) and
 * by the load and demo scripts (played over WebSockets like a person).
 * @module game/bot-policy
 */
import type { Chess, Move } from 'chess.js'

export type BotStyle = 'random' | 'greedy'

const VALUE: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }

export function toUci(m: Pick<Move, 'from' | 'to' | 'promotion'>): string {
  return `${m.from}${m.to}${m.promotion ?? ''}`
}

/** Returns a UCI move, or null when the side to move has none. */
export function chooseMove(chess: Chess, style: BotStyle, rng: () => number = Math.random): string | null {
  const moves = chess.moves({ verbose: true })
  if (moves.length === 0) return null
  const pick = (list: Move[]) => list[Math.floor(rng() * list.length)]
  if (style === 'random') return toUci(pick(moves))

  const mates = moves.filter((m) => m.san.endsWith('#'))
  if (mates.length > 0) return toUci(pick(mates))
  const captures = moves.filter((m) => m.captured)
  if (captures.length > 0) {
    const best = Math.max(...captures.map((m) => VALUE[m.captured!] * 10 - VALUE[m.piece]))
    return toUci(pick(captures.filter((m) => VALUE[m.captured!] * 10 - VALUE[m.piece] === best)))
  }
  const checks = moves.filter((m) => m.san.endsWith('+'))
  if (checks.length > 0 && rng() < 0.6) return toUci(pick(checks))
  return toUci(pick(moves))
}

/** Small seeded PRNG (mulberry32) so seeds and tests are repeatable. */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
