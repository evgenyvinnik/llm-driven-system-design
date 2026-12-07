import type { Move } from '@/types'

interface Props {
  moves: Move[]
  current?: number
  onSelect?: (ply: number) => void
  pendingSan?: string | null
}

/** Moves in numbered pairs. In replay, clicking a move jumps to it. */
export function MoveList({ moves, current, onSelect, pendingSan }: Props) {
  const firstBlack = moves[0]?.color === 'black'
  const rows: { n: number; white?: Move; black?: Move }[] = []
  moves.forEach((m) => {
    const idx = Math.floor((m.ply - 1 + (firstBlack ? 1 : 0)) / 2)
    rows[idx] ??= { n: idx + 1 }
    rows[idx][m.color] = m
  })
  const cell = (m?: Move) =>
    m ? (
      <button
        type="button"
        onClick={() => onSelect?.(m.ply)}
        disabled={!onSelect}
        className={`w-full rounded px-1.5 py-0.5 text-left font-mono ${current === m.ply ? 'bg-brass-300 text-ink-900' : 'hover:bg-ink-50'} disabled:cursor-default`}
      >
        {m.san}
      </button>
    ) : null
  return (
    <ol aria-label="Moves" className="max-h-72 overflow-y-auto text-sm">
      {rows.filter(Boolean).map((r) => (
        <li key={r.n} className="grid grid-cols-[2.5rem_1fr_1fr] items-center">
          <span className="text-ink-400">{r.n}.</span>
          {cell(r.white)}
          {cell(r.black)}
        </li>
      ))}
      {pendingSan && <li className="pl-10 font-mono text-ink-400">{pendingSan} …sending</li>}
      {moves.length === 0 && !pendingSan && <li className="py-2 text-ink-400">No moves yet</li>}
    </ol>
  )
}
