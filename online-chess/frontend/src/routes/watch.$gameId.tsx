import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect } from 'react'
import { Board } from '@/components/board/Board'
import { GameHeader } from '@/components/game/GameHeader'
import { MoveList } from '@/components/game/MoveList'
import { PlayerBar } from '@/components/game/PlayerBar'
import { ResultBanner } from '@/components/game/ResultBanner'
import { ClockIcon } from '@/components/icons'
import { Loading } from '@/components/shared/Feedback'
import { useNow } from '@/hooks/useNow'
import { displayClock } from '@/lib/format'
import { gatewayFor, gatewayPath } from '@/lib/gateway'
import { useAuthStore } from '@/stores/auth-store'
import { useLiveGame } from '@/stores/live-game'

export const Route = createFileRoute('/watch/$gameId')({ component: WatchPage })

/** Spectators: read-only, on a delayed feed. The delay is applied by the gateway, not here. */
function WatchPage() {
  const { gameId } = Route.useParams()
  const user = useAuthStore((s) => s.user)!
  const s = useLiveGame()
  useEffect(() => {
    useLiveGame.getState().start(gameId, 'watch', gatewayPath(gatewayFor(user.username)))
    return () => useLiveGame.getState().stop()
  }, [gameId, user.username])
  const now = useNow(100, s.game?.status === 'active')
  const game = s.game
  if (!game) return <Loading label="Joining the broadcast…" />
  const clocks = displayClock(s.clock, s.clockAt, now)
  const delaySec = Math.round(s.delayMs / 1000)

  return (
    <main className="mx-auto grid max-w-7xl gap-6 p-4 lg:grid-cols-[minmax(0,1fr)_360px]">
      <section className="mx-auto w-full max-w-[min(100%,78vh)] space-y-2">
        <GameHeader game={game} spectators={s.spectators} />
        <PlayerBar player={game.black} color="black" ms={clocks.black} running={s.clock?.running === 'black'} testId="clock-black" />
        <Board fen={game.fen} orientation="white" lastMove={s.moves.at(-1)?.uci} label="Chess board (spectating)" />
        <PlayerBar player={game.white} color="white" ms={clocks.white} running={s.clock?.running === 'white'} testId="clock-white" />
      </section>
      <aside className="space-y-3">
        <div className="card space-y-3">
          <div data-testid="delay-badge" className="flex items-center gap-2 rounded-md bg-plum-100 px-3 py-2 text-sm text-plum-700">
            <ClockIcon className="h-4 w-4" />
            {delaySec > 0 ? (
              <span>
                <strong>Broadcast delay {delaySec} s.</strong> You see each move {delaySec} s after it is played, so watching can't help either player.
              </span>
            ) : (
              <span>Live, no delay</span>
            )}
          </div>
          <p className="text-xs text-ink-400">
            Spectators can't move: this socket joined read-only. Gateway {s.gateway ?? '…'} · {s.connection === 'open' ? 'connected' : `reconnecting (attempt ${s.attempt})`}
          </p>
          <ResultBanner game={game} />
        </div>
        <div className="card">
          <h2 className="card-title">Moves</h2>
          <MoveList moves={s.moves} />
        </div>
        <Link to="/lobby" className="link text-sm">
          Back to the lobby
        </Link>
      </aside>
    </main>
  )
}
