import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { BotPanel } from '@/components/lobby/BotPanel'
import { LiveGames, MyGames } from '@/components/lobby/GameLists'
import { PoolGrid } from '@/components/lobby/PoolGrid'
import { SeekPanel } from '@/components/lobby/SeekPanel'
import { ErrorNote } from '@/components/shared/Feedback'
import { usePoll } from '@/hooks/usePoll'
import { api } from '@/services/api'
import type { RangeParams, Ticket, TimeControl } from '@/types'

export const Route = createFileRoute('/lobby')({ component: Lobby })

function Lobby() {
  const navigate = useNavigate()
  const [timeControls, setTimeControls] = useState<TimeControl[]>([])
  const [seek, setSeek] = useState<{ ticket: Ticket | null; params: RangeParams } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const queues = usePoll(() => api.queues(), 3000)
  const live = usePoll(() => api.liveGames(), 4000)
  const mine = usePoll(() => api.myActiveGames(), 5000)

  useEffect(() => {
    api.timeControls().then((r) => setTimeControls(r.timeControls)).catch((e) => setError(e.message))
  }, [])
  // Follow the ticket: the range widens while it waits, and a match takes us to the game.
  useEffect(() => {
    let stop = false
    const poll = async () => {
      try {
        const r = await api.mySeek()
        if (stop) return
        setSeek(r)
        if (r.ticket?.status === 'matched' && r.ticket.gameId && Date.now() - new Date(r.ticket.createdAt).getTime() < 120_000) {
          void navigate({ to: '/play/$gameId', params: { gameId: r.ticket.gameId } })
        }
      } catch (e) {
        setError((e as Error).message)
      }
    }
    void poll()
    const t = setInterval(() => void poll(), 1000)
    return () => {
      stop = true
      clearInterval(t)
    }
  }, [navigate])

  const waiting = seek?.ticket?.status === 'waiting' ? seek.ticket : null
  const startSeek = async (tc: string) => {
    try {
      setSeek(await api.seek(tc))
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const playBot = async (tc: string, bot: string) => {
    try {
      const { gameId } = await api.playBot(tc, bot)
      void navigate({ to: '/play/$gameId', params: { gameId } })
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <main className="mx-auto max-w-7xl space-y-5 p-4">
      <div>
        <h1 className="text-2xl font-semibold">Lobby</h1>
        <p className="text-sm text-ink-600">Pick a pool to seek an opponent. The longer you wait, the wider the rating range you accept.</p>
      </div>
      {error && <ErrorNote message={error} />}
      {waiting && seek && <SeekPanel ticket={waiting} params={seek.params} onCancel={() => void api.cancelSeek().then(() => setSeek({ ...seek, ticket: null }))} />}
      <PoolGrid timeControls={timeControls} queues={queues.data?.queues ?? []} seeking={waiting?.timeControl ?? null} onSeek={(tc) => void startSeek(tc)} />
      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-5">
          <MyGames games={mine.data?.games ?? []} />
          <BotPanel timeControls={timeControls} onPlay={(tc, bot) => void playBot(tc, bot)} />
        </div>
        <LiveGames games={live.data?.games ?? []} />
      </div>
    </main>
  )
}
