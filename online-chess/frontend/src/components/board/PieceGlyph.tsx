import type { PieceOnSquare } from '@/lib/board'

// Unicode chess glyphs (solid forms for both sides, coloured by fill), with the
// text-presentation selector so no platform swaps in an emoji pawn.
const GLYPH: Record<PieceOnSquare['type'], string> = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' }
const FONT = "'Apple Symbols','Segoe UI Symbol','Noto Sans Symbols 2','DejaVu Sans',serif"

interface Props {
  piece: PieceOnSquare
  x: number
  y: number
  size?: number
  ghost?: boolean
}

export function PieceGlyph({ piece, x, y, size = 100, ghost = false }: Props) {
  const white = piece.color === 'w'
  return (
    <text
      x={x + size / 2}
      y={y + size * 0.78}
      textAnchor="middle"
      fontSize={size * 0.82}
      fontFamily={FONT}
      fill={white ? '#fbf8f1' : '#231c2e'}
      stroke={white ? '#2a2337' : '#f4effa'}
      strokeWidth={white ? 2.6 : 1.1}
      paintOrder="stroke"
      opacity={ghost ? 0.35 : 1}
      style={{ pointerEvents: 'none', userSelect: 'none' }}
    >
      {GLYPH[piece.type] + '︎'}
    </text>
  )
}
