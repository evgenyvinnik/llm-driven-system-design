import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect } from 'react'
import { ReplayControls } from '@/components/archive/ReplayControls'
import { Board } from '@/components/board/Board'
import { GameHeader } from '@/components/game/GameHeader'
import { MoveList } from '@/components/game/MoveList'
import { PlayerBar } from '@/components/game/PlayerBar'
import { ResultBanner } from '@/components/game/ResultBanner'
import { ErrorNote, Loading } from '@/components/shared/Feedback'
import { usePoll } from '@/hooks/usePoll'
import { formatClock, formatMs } from '@/lib/format'
import { api } from '@/services/api'

export const Route = createFileRoute('/archive/$gameId')({
  validateSearch: (s: Record<string, unknown>): { ply?: number } => (s.ply === undefined ? {} : { ply: Number(s.ply) || 0 }),
  component: Replay,
})

function Replay() {
  const { gameId } = Route.useParams()
  const search = Route.useSearch()
  const navigate = useNavigate({ from: Route.fullPath })
  const { data, error } = usePoll(() => api.game(gameId), 0, [gameId])
  const total = data?.moves.length ?? 0
  const ply = Math.min(search.ply ?? total, total)
  const setPly = (p: number) => void navigate({ search: { ply: p }, replace: true })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return
      if (e.key === 'ArrowLeft') setPly(Math.max(0, ply - 1))
      if (e.key === 'ArrowRight') setPly(Math.min(total, ply + 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (error) return <main className="p-4"><ErrorNote message={error} /></main>
  if (!data) return <Loading />
  const { game, moves } = data
  const move = ply > 0 ? moves[ply - 1] : null
  const fen = move ? move.fen : game.initialFen
  const clock = move ? { white: move.whiteMs, black: move.blackMs } : { white: game.baseMs, black: game.baseMs }

  return (
    <main className="mx-auto grid max-w-7xl gap-6 p-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      <section className="mx-auto w-full max-w-[min(100%,78vh)] space-y-2">
        <GameHeader game={game} spectators={0} />
        <PlayerBar player={game.black} color="black" ms={clock.black} running={false} testId="clock-black" />
        <Board fen={fen} orientation="white" lastMove={move?.uci} label="Chess board (replay)" />
        <PlayerBar player={game.white} color="white" ms={clock.white} running={false} testId="clock-white" />
        <ReplayControls ply={ply} total={total} onChange={setPly} />
      </section>
      <aside className="space-y-3">
        <ResultBanner game={game} />
        <div className="card">
          <h2 className="card-title">Moves</h2>
          <MoveList moves={moves} current={ply} onSelect={setPly} />
        </div>
        <div className="card text-sm" aria-label="Move timing">
          <h2 className="card-title">Server timing for this move</h2>
          {move ? (
            <dl className="grid grid-cols-2 gap-y-1">
              <dt className="text-ink-400">Move</dt>
              <dd className="font-mono">{move.san}</dd>
              <dt className="text-ink-400">Think time (server)</dt>
              <dd>{formatMs(move.thinkMs)}</dd>
              <dt className="text-ink-400">Lag credited</dt>
              <dd>{move.lagCreditMs} ms</dd>
              <dt className="text-ink-400">Charged</dt>
              <dd>{formatMs(move.chargedMs)}</dd>
              <dt className="text-ink-400">Clocks after</dt>
              <dd className="font-mono">
                {formatClock(move.whiteMs)} / {formatClock(move.blackMs)}
              </dd>
            </dl>
          ) : (
            <p className="text-ink-400">Starting position. Step forward with → or the controls.</p>
          )}
        </div>
      </aside>
    </main>
  )
}
