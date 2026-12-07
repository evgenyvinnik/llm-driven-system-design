import { useEffect, useState } from 'react'
import { BoltIcon } from '@/components/icons'
import { formatMs } from '@/lib/format'
import { api } from '@/services/api'
import type { Move } from '@/types'

interface Props {
  lastMine: Move | null
  lagCapMs: number
}

/** Demo switches: drop this socket server-side, or slow it down to watch lag compensation. */
export function ChaosPanel({ lastMine, lagCapMs }: Props) {
  const [latency, setLatency] = useState(0)
  useEffect(() => {
    api.chaosMe().then((r) => setLatency(r.latencyMs)).catch(() => undefined)
  }, [])
  const choose = async (ms: number) => {
    await api.chaosLatency(ms)
    setLatency(ms)
  }
  return (
    <details className="card text-sm">
      <summary className="flex cursor-pointer items-center gap-1.5 font-medium text-ink-600">
        <BoltIcon /> Chaos and clock details
      </summary>
      <div className="mt-3 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="btn-secondary" onClick={() => void api.chaosDrop()}>
            Drop my connection
          </button>
          <label className="flex items-center gap-1">
            Added latency
            <select value={latency} onChange={(e) => void choose(Number(e.target.value))} className="rounded border border-ink-200 px-1 py-0.5">
              {[0, 150, 600, 2000].map((ms) => (
                <option key={ms} value={ms}>
                  {ms} ms
                </option>
              ))}
            </select>
          </label>
        </div>
        {lastMine ? (
          <p data-testid="last-move-timing" className="text-ink-600">
            Your last move ({lastMine.san}): think time {formatMs(lastMine.thinkMs)}, lag credited {lastMine.lagCreditMs} ms (cap {lagCapMs} ms), charged {formatMs(lastMine.chargedMs)}.
          </p>
        ) : (
          <p className="text-ink-400">Make a move to see how the server timed it.</p>
        )}
      </div>
    </details>
  )
}
