import { Link } from '@tanstack/react-router'
import { EyeIcon } from '@/components/icons'
import { Empty } from '@/components/shared/Feedback'
import { timeAgo } from '@/lib/format'
import type { GameSummary } from '@/types'

export function MyGames({ games }: { games: GameSummary[] }) {
  if (games.length === 0) return null
  return (
    <div className="card">
      <h2 className="card-title">Your games in progress</h2>
      <ul className="divide-y divide-ink-50 text-sm">
        {games.map((g) => (
          <li key={g.id} className="flex items-center justify-between py-2">
            <span>
              {g.white.displayName} vs {g.black.displayName} <span className="text-ink-400">· {g.timeControl}</span>
            </span>
            <Link to="/play/$gameId" params={{ gameId: g.id }} className="btn-primary">
              Resume
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function LiveGames({ games }: { games: GameSummary[] }) {
  return (
    <div className="card">
      <h2 className="card-title">Live now</h2>
      {games.length === 0 ? (
        <Empty>No games in progress</Empty>
      ) : (
        <ul className="divide-y divide-ink-50 text-sm">
          {games.map((g) => (
            <li key={g.id} className="flex items-center justify-between gap-2 py-2">
              <span className="min-w-0 truncate">
                {g.white.displayName} vs {g.black.displayName}
                <span className="text-ink-400">
                  {' '}
                  · {g.timeControl} · started {timeAgo(g.createdAt)}
                </span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="chip bg-ink-100 text-ink-600">
                  <EyeIcon className="h-3.5 w-3.5" /> {g.spectators ?? 0}
                </span>
                <Link to="/watch/$gameId" params={{ gameId: g.id }} className="btn-secondary">
                  Watch
                </Link>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
