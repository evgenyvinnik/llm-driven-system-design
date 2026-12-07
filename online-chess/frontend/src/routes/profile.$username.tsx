import { createFileRoute } from '@tanstack/react-router'
import { GameTable } from '@/components/archive/GameTable'
import { RatingChart } from '@/components/profile/RatingChart'
import { ErrorNote, Loading } from '@/components/shared/Feedback'
import { usePoll } from '@/hooks/usePoll'
import { api } from '@/services/api'

export const Route = createFileRoute('/profile/$username')({ component: ProfilePage })

function ProfilePage() {
  const { username } = Route.useParams()
  const profile = usePoll(() => api.profile(username), 0, [username])
  const games = usePoll(() => api.archive(username), 0, [username])
  if (profile.error) return <main className="p-4"><ErrorNote message={profile.error} /></main>
  if (!profile.data) return <Loading />
  const p = profile.data
  return (
    <main className="mx-auto max-w-7xl space-y-5 p-4">
      <div className="flex flex-wrap items-baseline gap-3">
        <h1 className="text-2xl font-semibold">{p.user.displayName}</h1>
        <span className="text-ink-400">@{p.user.username}</span>
        <span className="text-sm text-ink-600">
          {p.record.wins} wins · {p.record.losses} losses · {p.record.draws} draws
        </span>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {p.ratings.map((r) => (
          <div key={r.category} className="card">
            <div className="text-xs uppercase tracking-wide text-ink-400">{r.category}</div>
            <div className="text-3xl font-semibold">{r.rating}</div>
            <div className="text-xs text-ink-400">
              ±{r.rd} RD · {r.gamesPlayed} games
            </div>
          </div>
        ))}
      </div>
      <div className="card">
        <h2 className="card-title">Rating history (Glicko-2, updated once per finished rated game)</h2>
        <RatingChart history={p.history} />
      </div>
      <div className="card overflow-x-auto">
        <h2 className="card-title">Recent games</h2>
        {games.data && <GameTable games={games.data.games.slice(0, 15)} label="Recent games" />}
      </div>
    </main>
  )
}
