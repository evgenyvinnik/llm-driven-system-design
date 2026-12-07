/**
 * Glicko-2 (Glickman, 2013), one game per rating period, as most online chess
 * sites run it. Chosen over Elo because each rating carries a deviation (RD): a
 * new player's rating moves fast and settles as games accumulate, and matchmaking
 * could use the RD to widen the search for uncertain ratings.
 * @module ratings/glicko2
 */

export interface Glicko {
  rating: number
  rd: number
  volatility: number
}

const SCALE = 173.7178
const TAU = 0.5
const EPSILON = 0.000001
export const MIN_RD = 45
export const MAX_RD = 350

/** Score is 1 (win), 0.5 (draw) or 0 (loss) from the player's point of view. */
export function glicko2Update(player: Glicko, opponent: Glicko, score: number): Glicko {
  const mu = (player.rating - 1500) / SCALE
  const phi = player.rd / SCALE
  const sigma = player.volatility
  const muJ = (opponent.rating - 1500) / SCALE
  const phiJ = opponent.rd / SCALE

  const g = 1 / Math.sqrt(1 + (3 * phiJ * phiJ) / (Math.PI * Math.PI))
  const e = 1 / (1 + Math.exp(-g * (mu - muJ)))
  const v = 1 / (g * g * e * (1 - e))
  const delta = v * g * (score - e)

  // Step 5: new volatility by the Illinois algorithm.
  const a = Math.log(sigma * sigma)
  const f = (x: number) => {
    const ex = Math.exp(x)
    return (ex * (delta * delta - phi * phi - v - ex)) / (2 * (phi * phi + v + ex) ** 2) - (x - a) / (TAU * TAU)
  }
  let A = a
  let B: number
  if (delta * delta > phi * phi + v) {
    B = Math.log(delta * delta - phi * phi - v)
  } else {
    let k = 1
    while (f(a - k * TAU) < 0) k++
    B = a - k * TAU
  }
  let fA = f(A)
  let fB = f(B)
  for (let i = 0; i < 100 && Math.abs(B - A) > EPSILON; i++) {
    const C = A + ((A - B) * fA) / (fB - fA)
    const fC = f(C)
    if (fC * fB <= 0) {
      A = B
      fA = fB
    } else {
      fA = fA / 2
    }
    B = C
    fB = fC
  }
  const newSigma = Math.exp(A / 2)

  const phiStar = Math.sqrt(phi * phi + newSigma * newSigma)
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v)
  const newMu = mu + newPhi * newPhi * g * (score - e)

  return {
    rating: newMu * SCALE + 1500,
    rd: Math.min(MAX_RD, Math.max(MIN_RD, newPhi * SCALE)),
    volatility: newSigma,
  }
}

/** Scores for white and black from a result string. */
export function scores(result: '1-0' | '0-1' | '1/2-1/2'): { white: number; black: number } {
  if (result === '1-0') return { white: 1, black: 0 }
  if (result === '0-1') return { white: 0, black: 1 }
  return { white: 0.5, black: 0.5 }
}
