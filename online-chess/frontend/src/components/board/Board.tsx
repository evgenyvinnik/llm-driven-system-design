/**
 * The board: an SVG with drag-and-drop, click-to-move and a keyboard cursor
 * (arrow keys, Enter to pick up and drop, Escape to cancel). Read-only when it
 * isn't the viewer's turn or the viewer is a spectator.
 */
import { useMemo, useRef } from 'react'
import { checkedKingSquare, describeSquare, FILES, piecesFromFen, squareToXY } from '@/lib/board'
import type { Color } from '@/types'
import { PieceGlyph } from './PieceGlyph'
import { useBoardInput } from './useBoardInput'

const LIGHT = '#ece6f2'
const DARK = '#8f7fa8'

interface Props {
  fen: string
  orientation: Color
  myColor?: Color | null
  canMove?: boolean
  lastMove?: string | null
  promotion?: string
  onMove?: (uci: string) => void
  label?: string
}

export function Board({ fen, orientation, myColor = null, canMove = false, lastMove = null, promotion = 'q', onMove, label = 'Chess board' }: Props) {
  const svgRef = useRef<SVGSVGElement>(null)
  const pieces = useMemo(() => piecesFromFen(fen), [fen])
  const check = useMemo(() => checkedKingSquare(fen), [fen])
  const input = useBoardInput({ svgRef, fen, orientation, pieces, canMove, myColor, promotion, onMove })
  const at = (sq: string) => squareToXY(sq, orientation)
  const lastSquares = lastMove ? [lastMove.slice(0, 2), lastMove.slice(2, 4)] : []

  const squares = []
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      squares.push(<rect key={`${row}${col}`} x={col * 100} y={row * 100} width={100} height={100} fill={(row + col) % 2 === 0 ? LIGHT : DARK} />)
    }
  }

  const highlight = (sq: string, fill: string, key: string) => {
    const { col, row } = at(sq)
    return <rect key={key} x={col * 100} y={row * 100} width={100} height={100} fill={fill} />
  }

  return (
    <div className="relative w-full select-none" style={{ aspectRatio: '1 / 1' }}>
      <svg
        ref={svgRef}
        viewBox="0 0 800 800"
        role="application"
        aria-label={label}
        aria-roledescription="chess board"
        tabIndex={0}
        className="h-full w-full touch-none rounded-md shadow-lg outline-none ring-brass-500 focus-visible:ring-4"
        data-fen={fen}
        {...input.handlers}
      >
        {squares}
        {lastSquares.map((sq, i) => highlight(sq, 'rgba(212,161,47,0.45)', `last${i}`))}
        {check && highlight(check, 'rgba(225,29,72,0.55)', 'check')}
        {input.selected && highlight(input.selected, 'rgba(240,207,126,0.75)', 'sel')}
        {FILES.map((f, i) => (
          <text key={f} x={(orientation === 'white' ? i : 7 - i) * 100 + 92} y={794} fontSize={15} textAnchor="end" fill={(orientation === 'white' ? i : 7 - i) % 2 === 0 ? LIGHT : DARK} style={{ pointerEvents: 'none' }}>
            {f}
          </text>
        ))}
        {[1, 2, 3, 4, 5, 6, 7, 8].map((r) => (
          <text key={r} x={5} y={(orientation === 'white' ? 8 - r : r - 1) * 100 + 18} fontSize={15} fill={(orientation === 'white' ? 8 - r : r - 1) % 2 === 0 ? DARK : LIGHT} style={{ pointerEvents: 'none' }}>
            {r}
          </text>
        ))}
        {[...pieces].map(([sq, p]) => {
          const { col, row } = at(sq)
          return <PieceGlyph key={sq} piece={p} x={col * 100} y={row * 100} ghost={input.drag?.from === sq} />
        })}
        {input.targets.map((sq) => {
          const { col, row } = at(sq)
          return pieces.has(sq) ? (
            <circle key={`t${sq}`} cx={col * 100 + 50} cy={row * 100 + 50} r={46} fill="none" stroke="rgba(42,35,55,0.45)" strokeWidth={7} />
          ) : (
            <circle key={`t${sq}`} cx={col * 100 + 50} cy={row * 100 + 50} r={15} fill="rgba(42,35,55,0.4)" />
          )
        })}
        {(() => {
          const { col, row } = at(input.cursor)
          return <rect className="board-cursor" x={col * 100 + 3} y={row * 100 + 3} width={94} height={94} fill="none" stroke="#d4a12f" strokeWidth={6} strokeDasharray="14 8" />
        })()}
        {input.drag && pieces.get(input.drag.from) && <PieceGlyph piece={pieces.get(input.drag.from)!} x={input.drag.x - 55} y={input.drag.y - 55} size={110} />}
      </svg>
      <p className="sr-only" aria-live="polite">
        {describeSquare(input.cursor, pieces.get(input.cursor))}
        {input.selected ? `. Selected ${input.selected}` : ''}
      </p>
    </div>
  )
}
