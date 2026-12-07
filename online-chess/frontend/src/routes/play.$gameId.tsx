import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'
import { Board } from '@/components/board/Board'
import { MoveInput } from '@/components/board/MoveInput'
import { ChaosPanel } from '@/components/game/ChaosPanel'
import { ConnectionBadge } from '@/components/game/ConnectionBadge'
import { GameActions } from '@/components/game/GameActions'
import { GameHeader } from '@/components/game/GameHeader'
import { MoveList } from '@/components/game/MoveList'
import { PlayerBar } from '@/components/game/PlayerBar'
import { ResultBanner } from '@/components/game/ResultBanner'
import { Loading } from '@/components/shared/Feedback'
import { useNow } from '@/hooks/useNow'
import { applyUci, turnOf } from '@/lib/board'
import { displayClock } from '@/lib/format'
import { gatewayFor, gatewayPath, setGateway } from '@/lib/gateway'
import { useAuthStore } from '@/stores/auth-store'
import { useLiveGame } from '@/stores/live-game'

export const Route = createFileRoute('/play/$gameId')({ component: PlayPage })

function PlayPage() {
  const { gameId } = Route.useParams()
  const user = useAuthStore((s) => s.user)!
  const [choice, setChoice] = useState(() => gatewayFor(user.username))
  const [promotion, setPromotion] = useState('q')
  const s = useLiveGame()
  useEffect(() => {
    useLiveGame.getState().start(gameId, 'play', gatewayPath(choice))
    return () => useLiveGame.getState().stop()
  }, [gameId, choice])
  const now = useNow(100, s.game?.status === 'active')
  const game = s.game
  const displayFen = useMemo(() => (game && s.pending ? applyUci(game.fen, s.pending.uci) : (game?.fen ?? '')), [game, s.pending])

  if (!game) {
    return s.notice ? (
      <main className="mx-auto max-w-xl p-6 text-sm">
        <p className="mb-2">{s.notice}</p>
        <Link to="/watch/$gameId" params={{ gameId }} className="link">
          Watch this game instead
        </Link>
      </main>
    ) : (
      <Loading label="Connecting to the game…" />
    )
  }
  const myColor = game.white.id === user.id ? 'white' : 'black'
  const opp = myColor === 'white' ? 'black' : 'white'
  const clocks = displayClock(s.clock, s.clockAt, now)
  const canMove = game.status === 'active' && !s.pending && turnOf(game.fen) === myColor
  const lastMine = [...s.moves].reverse().find((m) => m.color === myColor) ?? null
  const switchGateway = () => {
    const next = choice === 'a' ? 'b' : 'a'
    setGateway(user.username, next)
    setChoice(next)
  }

  return (
    <main className="mx-auto grid max-w-7xl gap-6 p-4 lg:grid-cols-[minmax(0,1fr)_380px]">
      <section className="mx-auto w-full max-w-[min(100%,78vh)] space-y-2">
        <GameHeader game={game} spectators={s.spectators} />
        <PlayerBar player={game[opp]} color={opp} ms={clocks[opp]} running={s.clock?.running === opp} testId="clock-opponent" />
        <div className="relative">
          <Board fen={displayFen} orientation={myColor} myColor={myColor} canMove={canMove} lastMove={s.pending?.uci ?? s.moves.at(-1)?.uci} promotion={promotion} onMove={s.move} />
          {s.connection !== 'open' && (
            <div data-testid="reconnecting" className="absolute inset-x-0 top-2 mx-auto w-fit rounded-full bg-amber-100 px-3 py-1 text-sm font-medium text-amber-900 shadow">
              Connection lost, reconnecting… your moves are kept
            </div>
          )}
        </div>
        <PlayerBar player={game[myColor]} color={myColor} ms={clocks[myColor]} running={s.clock?.running === myColor} testId="clock-me" />
      </section>
      <aside className="space-y-3">
        <div className="card space-y-3">
          <ConnectionBadge status={s.connection} attempt={s.attempt} reconnects={s.reconnects} gateway={s.gateway} rttMs={s.rttMs} writer={game.writerInstance} choice={choice} onSwitch={switchGateway} />
          <ResultBanner game={game} />
          {s.notice && (
            <p data-testid="notice" className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900">
              {s.notice}
            </p>
          )}
          <GameActions game={game} myColor={myColor} onAct={s.act} />
        </div>
        <div className="card">
          <h2 className="card-title">Moves</h2>
          <MoveList moves={s.moves} pendingSan={s.pending ? s.pending.uci : null} />
        </div>
        <div className="card space-y-2">
          <MoveInput fen={game.fen} disabled={!canMove} onMove={s.move} />
          <label className="flex items-center gap-2 text-xs text-ink-600">
            Promote to
            <select value={promotion} onChange={(e) => setPromotion(e.target.value)} className="rounded border border-ink-200 px-1 py-0.5">
              <option value="q">Queen</option>
              <option value="r">Rook</option>
              <option value="b">Bishop</option>
              <option value="n">Knight</option>
            </select>
          </label>
        </div>
        <ChaosPanel lastMine={lastMine} lagCapMs={s.lagCapMs} />
      </aside>
    </main>
  )
}
