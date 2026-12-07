/**
 * Board helpers over chess.js. The client uses chess.js only for move hints and
 * to show a pending move; the server's position is the one that counts.
 */
import { Chess, type Square } from 'chess.js'
import type { Color } from '@/types'

export const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const

export interface PieceOnSquare {
  type: 'p' | 'n' | 'b' | 'r' | 'q' | 'k'
  color: 'w' | 'b'
}

export function piecesFromFen(fen: string): Map<string, PieceOnSquare> {
  const out = new Map<string, PieceOnSquare>()
  const chess = new Chess(fen)
  for (const row of chess.board()) for (const sq of row) if (sq) out.set(sq.square, { type: sq.type, color: sq.color })
  return out
}

/** Board coordinates (0..7 from the top-left as drawn) for a square, given the orientation. */
export function squareToXY(square: string, orientation: Color): { col: number; row: number } {
  const file = FILES.indexOf(square[0] as (typeof FILES)[number])
  const rank = Number(square[1])
  return orientation === 'white' ? { col: file, row: 8 - rank } : { col: 7 - file, row: rank - 1 }
}

export function xyToSquare(col: number, row: number, orientation: Color): string | null {
  if (col < 0 || col > 7 || row < 0 || row > 7) return null
  return orientation === 'white' ? `${FILES[col]}${8 - row}` : `${FILES[7 - col]}${row + 1}`
}

export function legalTargets(fen: string, from: string): string[] {
  try {
    return new Chess(fen).moves({ square: from as Square, verbose: true }).map((m) => m.to)
  } catch {
    return []
  }
}

/** The UCI string for from→to if legal (promoting to `promotion` when needed), else null. */
export function uciFor(fen: string, from: string, to: string, promotion = 'q'): string | null {
  const moves = new Chess(fen).moves({ square: from as Square, verbose: true }).filter((m) => m.to === to)
  if (moves.length === 0) return null
  const m = moves.find((x) => !x.promotion || x.promotion === promotion) ?? moves[0]
  return `${m.from}${m.to}${m.promotion ?? ''}`
}

/** Accepts SAN ("Nf3", "exd5", "O-O") or UCI ("g1f3"). */
export function parseTypedMove(fen: string, text: string): string | null {
  const t = text.trim()
  if (!t) return null
  const chess = new Chess(fen)
  try {
    const uci = /^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(t) ? { from: t.slice(0, 2).toLowerCase(), to: t.slice(2, 4).toLowerCase(), promotion: t[4]?.toLowerCase() } : t
    const m = chess.move(uci)
    return `${m.from}${m.to}${m.promotion ?? ''}`
  } catch {
    return null
  }
}

export function applyUci(fen: string, uci: string): string {
  try {
    const chess = new Chess(fen)
    chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] })
    return chess.fen()
  } catch {
    return fen
  }
}

export function checkedKingSquare(fen: string): string | null {
  const chess = new Chess(fen)
  if (!chess.inCheck()) return null
  const turn = chess.turn()
  for (const row of chess.board()) for (const sq of row) if (sq && sq.type === 'k' && sq.color === turn) return sq.square
  return null
}

export function turnOf(fen: string): Color {
  return fen.split(' ')[1] === 'b' ? 'black' : 'white'
}

export function describeSquare(square: string, piece: PieceOnSquare | undefined): string {
  if (!piece) return `${square}, empty`
  const names = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' }
  return `${square}, ${piece.color === 'w' ? 'white' : 'black'} ${names[piece.type]}`
}
