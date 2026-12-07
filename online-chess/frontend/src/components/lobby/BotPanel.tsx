import { useState } from 'react'
import { RobotIcon } from '@/components/icons'
import type { TimeControl } from '@/types'

interface Props {
  timeControls: TimeControl[]
  onPlay: (timeControl: string, bot: string) => void
}

export function BotPanel({ timeControls, onPlay }: Props) {
  const [tc, setTc] = useState('10+5')
  return (
    <div className="card space-y-3">
      <h2 className="card-title">Play a house bot</h2>
      <p className="text-sm text-ink-600">Unrated. The game's writer plays the bot's moves itself: legal moves only, no engine.</p>
      <div className="flex flex-wrap items-center gap-2">
        <select value={tc} onChange={(e) => setTc(e.target.value)} className="rounded-md border border-ink-200 px-2 py-1.5 text-sm" aria-label="Bot time control">
          {timeControls.map((t) => (
            <option key={t.id} value={t.id}>
              {t.id} {t.label}
            </option>
          ))}
        </select>
        <button type="button" className="btn-primary" onClick={() => onPlay(tc, 'greedy-bot')}>
          <RobotIcon /> Greedy bot
        </button>
        <button type="button" className="btn-secondary" onClick={() => onPlay(tc, 'random-bot')}>
          <RobotIcon /> Random bot
        </button>
      </div>
    </div>
  )
}
