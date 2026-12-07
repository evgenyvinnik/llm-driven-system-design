import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { GameTable } from '@/components/archive/GameTable'
import { Empty, ErrorNote, Loading } from '@/components/shared/Feedback'
import { usePoll } from '@/hooks/usePoll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/archive/')({ component: Archive })

function Archive() {
  const user = useAuthStore((s) => s.user)!
  const [mineOnly, setMineOnly] = useState(false)
  const { data, error } = usePoll(() => api.archive(mineOnly ? user.username : undefined), 0, [mineOnly])
  return (
    <main className="mx-auto max-w-7xl space-y-4 p-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold">Game archive</h1>
          <p className="text-sm text-ink-600">Finished games, replayable move by move from the stored move log.</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} /> Only my games
        </label>
      </div>
      {error && <ErrorNote message={error} />}
      <div className="card overflow-x-auto">{!data ? <Loading /> : data.games.length === 0 ? <Empty>No finished games yet</Empty> : <GameTable games={data.games} label="Finished games" />}</div>
    </main>
  )
}
