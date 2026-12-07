/**
 * Chess rules that sit on top of chess.js: how a position ends a game, whether a
 * player who flags still loses, and time controls.
 * @module game/rules
 */
import { Chess, type Square } from 'chess.js'
import type { Color, EndInfo } from './types.js'

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1'

export interface TimeControl {
  id: string
  baseMs: number
  incrementMs: number
  category: Category
  label: string
}

export type Category = 'bullet' | 'blitz' | 'rapid' | 'classical'

/** The pools a player can seek in. */
export const TIME_CONTROLS: TimeControl[] = [
  tc(1, 0, 'Bullet'),
  tc(3, 2, 'Blitz'),
  tc(5, 3, 'Blitz'),
  tc(10, 5, 'Rapid'),
  tc(30, 0, 'Classical'),
]

function tc(minutes: number, incSeconds: number, label: string): TimeControl {
  const baseMs = minutes * 60_000
  const incrementMs = incSeconds * 1000
  return { id: `${minutes}+${incSeconds}`, baseMs, incrementMs, category: categoryOf(baseMs, incrementMs), label }
}

/** Estimated game length = base + 40 × increment, the usual online convention. */
export function categoryOf(baseMs: number, incrementMs: number): Category {
  const estimate = baseMs / 1000 + (40 * incrementMs) / 1000
  if (estimate < 180) return 'bullet'
  if (estimate < 480) return 'blitz'
  if (estimate < 1500) return 'rapid'
  return 'classical'
}

export function findTimeControl(id: string): TimeControl | undefined {
  return TIME_CONTROLS.find((t) => t.id === id)
}

/** Formats a custom clock as a time-control label ('0.5+0' for 30 s). */
export function timeControlLabel(baseMs: number, incrementMs: number): string {
  const minutes = baseMs / 60_000
  const m = Number.isInteger(minutes) ? String(minutes) : String(Math.round(minutes * 100) / 100)
  return `${m}+${Math.round(incrementMs / 1000)}`
}

export function colorOf(turn: 'w' | 'b'): Color {
  return turn === 'w' ? 'white' : 'black'
}

export function opposite(c: Color): Color {
  return c === 'white' ? 'black' : 'white'
}

export function winFor(c: Color): '1-0' | '0-1' {
  return c === 'white' ? '1-0' : '0-1'
}

/**
 * The game-ending condition of the current position, if any. The draws are
 * automatic (no claim needed): threefold repetition and the fifty-move rule end
 * the game the moment they occur. chess.js needs the full move history for
 * repetition, which is why the writer rebuilds by replaying the move log.
 */
export function positionOutcome(chess: Chess): EndInfo | null {
  if (chess.isCheckmate()) {
    // The side to move is mated.
    return { status: 'finished', result: winFor(opposite(colorOf(chess.turn()))), reason: 'checkmate' }
  }
  if (chess.isStalemate()) return { status: 'finished', result: '1/2-1/2', reason: 'stalemate' }
  if (chess.isInsufficientMaterial()) return { status: 'finished', result: '1/2-1/2', reason: 'insufficient_material' }
  if (chess.isThreefoldRepetition()) return { status: 'finished', result: '1/2-1/2', reason: 'threefold_repetition' }
  if (chess.isDrawByFiftyMoves()) return { status: 'finished', result: '1/2-1/2', reason: 'fifty_move_rule' }
  return null
}

/**
 * Can `side` still deliver checkmate? Used when the *other* side runs out of time:
 * a player who flags doesn't lose if the opponent can't mate.
 *
 * We use the conservative rule most online sites and the USCF use: a lone king,
 * or a king with a single minor piece (one bishop or one knight), can't win on
 * time. FIDE's wording ("any series of legal moves") also counts helpmates such
 * as K+N against K+pawn; that needs a search, and the difference is stated in
 * architecture.md.
 */
export function canCheckmate(chess: Chess, side: Color): boolean {
  const code = side === 'white' ? 'w' : 'b'
  let minors = 0
  for (const row of chess.board()) {
    for (const sq of row) {
      if (!sq || sq.color !== code) continue
      if (sq.type === 'p' || sq.type === 'r' || sq.type === 'q') return true
      if (sq.type === 'n' || sq.type === 'b') minors++
    }
  }
  return minors >= 2
}

/** Result when `flagged` runs out of time. */
export function timeoutOutcome(chess: Chess, flagged: Color): EndInfo {
  const winner = opposite(flagged)
  if (!canCheckmate(chess, winner)) {
    return { status: 'finished', result: '1/2-1/2', reason: 'timeout_vs_insufficient_material' }
  }
  return { status: 'finished', result: winFor(winner), reason: 'timeout' }
}

const UCI = /^([a-h][1-8])([a-h][1-8])([qrbn])?$/

/** Parses 'e2e4' / 'e7e8q'. Returns null for anything else. */
export function parseUci(uci: string): { from: Square; to: Square; promotion?: string } | null {
  const m = UCI.exec(uci)
  if (!m) return null
  return { from: m[1] as Square, to: m[2] as Square, promotion: m[3] }
}

/** Rebuilds a game from its initial position and move list (UCI). Throws on an illegal move. */
export function replay(initialFen: string, ucis: string[]): Chess {
  const chess = new Chess(initialFen)
  for (const uci of ucis) {
    const parsed = parseUci(uci)
    if (!parsed) throw new Error(`bad uci in move log: ${uci}`)
    chess.move(parsed)
  }
  return chess
}
