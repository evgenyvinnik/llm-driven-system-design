/**
 * Selection, drag and keyboard input for the board. Produces a UCI move through
 * onMove; legality hints come from chess.js on the client, legality itself is
 * decided by the server.
 */
import { useCallback, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react'
import { legalTargets, uciFor, xyToSquare, squareToXY, type PieceOnSquare } from '@/lib/board'
import type { Color } from '@/types'

interface Options {
  svgRef: RefObject<SVGSVGElement | null>
  fen: string
  orientation: Color
  pieces: Map<string, PieceOnSquare>
  canMove: boolean
  myColor: Color | null
  promotion: string
  onMove?: (uci: string) => void
}

export function useBoardInput(o: Options) {
  const [selected, setSelected] = useState<string | null>(null)
  const [drag, setDrag] = useState<{ from: string; x: number; y: number } | null>(null)
  const [cursor, setCursor] = useState<string>(o.orientation === 'white' ? 'e2' : 'e7')
  const own = useCallback(
    (sq: string) => {
      const p = o.pieces.get(sq)
      return !!p && !!o.myColor && (p.color === 'w') === (o.myColor === 'white')
    },
    [o.pieces, o.myColor],
  )
  const targets = selected && o.canMove ? legalTargets(o.fen, selected) : []

  const pointToBoard = (e: PointerEvent<SVGSVGElement>) => {
    const rect = o.svgRef.current!.getBoundingClientRect()
    const x = ((e.clientX - rect.left) / rect.width) * 800
    const y = ((e.clientY - rect.top) / rect.height) * 800
    return { x, y, square: xyToSquare(Math.floor(x / 100), Math.floor(y / 100), o.orientation) }
  }

  const tryMove = (from: string, to: string) => {
    const uci = uciFor(o.fen, from, to, o.promotion)
    setSelected(null)
    if (uci) o.onMove?.(uci)
    return !!uci
  }

  const activate = (square: string) => {
    if (!o.canMove) return
    if (selected && selected !== square && targets.includes(square)) return void tryMove(selected, square)
    setSelected(own(square) && selected !== square ? square : null)
  }

  const onPointerDown = (e: PointerEvent<SVGSVGElement>) => {
    const { x, y, square } = pointToBoard(e)
    if (!square || !o.canMove) return
    if (selected && targets.includes(square)) return void tryMove(selected, square)
    if (!own(square)) return setSelected(null)
    e.currentTarget.setPointerCapture(e.pointerId)
    setSelected(square)
    setDrag({ from: square, x, y })
  }
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    if (!drag) return
    const { x, y } = pointToBoard(e)
    setDrag({ ...drag, x, y })
  }
  const onPointerUp = (e: PointerEvent<SVGSVGElement>) => {
    if (!drag) return
    const { square } = pointToBoard(e)
    setDrag(null)
    if (square && square !== drag.from) tryMove(drag.from, square)
  }

  const onKeyDown = (e: KeyboardEvent<SVGSVGElement>) => {
    const { col, row } = squareToXY(cursor, o.orientation)
    const step: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
    if (step[e.key]) {
      e.preventDefault()
      const next = xyToSquare(col + step[e.key][0], row + step[e.key][1], o.orientation)
      if (next) setCursor(next)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      activate(cursor)
    } else if (e.key === 'Escape') setSelected(null)
  }

  return { selected, drag, cursor, targets, activate, handlers: { onPointerDown, onPointerMove, onPointerUp, onKeyDown } }
}
