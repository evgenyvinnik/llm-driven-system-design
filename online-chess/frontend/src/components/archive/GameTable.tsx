import { Link } from '@tanstack/react-router'
import { reasonLabel, timeAgo } from '@/lib/format'
import type { GameSummary } from '@/types'

export function GameTable({ games, label }: { games: GameSummary[]; label: string }) {
  return (
    <table className="table" aria-label={label}>
      <thead>
        <tr>
          <th>White</th>
          <th>Black</th>
          <th>Result</th>
          <th>Ending</th>
          <th>Control</th>
          <th>Moves</th>
          <th>Ended</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {games.map((g) => (
          <tr key={g.id}>
            <td>
              {g.white.displayName} <span className="text-ink-400">{g.white.rating ?? ''}</span>
            </td>
            <td>
              {g.black.displayName} <span className="text-ink-400">{g.black.rating ?? ''}</span>
            </td>
            <td className="font-mono font-semibold">{g.result ?? '–'}</td>
            <td className="text-ink-600">{reasonLabel(g.endReason)}</td>
            <td>
              <span className="font-mono">{g.timeControl}</span> <span className="text-ink-400">{g.rated ? 'rated' : 'casual'}</span>
            </td>
            <td>{Math.ceil((g.ply ?? 0) / 2)}</td>
            <td className="text-ink-400">{timeAgo(g.endedAt)}</td>
            <td>
              <Link to="/archive/$gameId" params={{ gameId: g.id }} className="link">
                Replay
              </Link>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
