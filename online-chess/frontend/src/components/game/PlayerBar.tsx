import { formatClock, ratingDiffText } from '@/lib/format'
import type { Color, Player } from '@/types'

interface Props {
  player: Player
  color: Color
  ms: number
  running: boolean
  testId: string
}

/** Name, rating and clock for one side. The clock is display only: the server decides flag falls. */
export function PlayerBar({ player, color, ms, running, testId }: Props) {
  const low = ms < 20_000
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg bg-white px-3 py-2 shadow-sm">
      <div className="flex min-w-0 items-center gap-2">
        <span className={`h-3 w-3 shrink-0 rounded-full border border-ink-400 ${color === 'white' ? 'bg-white' : 'bg-ink-900'}`} />
        <span className="truncate font-medium">{player.displayName}</span>
        {player.rating !== null && <span className="text-sm text-ink-400">{player.rating}</span>}
        {player.ratingDiff !== null && (
          <span className={`chip ${player.ratingDiff >= 0 ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>{ratingDiffText(player.ratingDiff)}</span>
        )}
        {player.isBot && <span className="chip bg-ink-100 text-ink-600">bot</span>}
      </div>
      <span
        data-testid={testId}
        aria-label={`${color} clock`}
        className={`rounded-md px-3 py-1 font-mono text-2xl tabular-nums ${running ? (low ? 'bg-rose-600 text-white' : 'bg-ink-800 text-brass-100') : 'bg-ink-100 text-ink-600'}`}
      >
        {formatClock(ms)}
      </span>
    </div>
  )
}
