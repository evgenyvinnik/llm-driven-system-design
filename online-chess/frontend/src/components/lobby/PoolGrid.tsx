import { SearchIcon } from '@/components/icons'
import type { QueueSize, TimeControl } from '@/types'

interface Props {
  timeControls: TimeControl[]
  queues: QueueSize[]
  seeking: string | null
  onSeek: (timeControl: string) => void
}

export function PoolGrid({ timeControls, queues, seeking, onSeek }: Props) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      {timeControls.map((tc) => {
        const q = queues.find((x) => x.timeControl === tc.id)
        const active = seeking === tc.id
        return (
          <button
            key={tc.id}
            type="button"
            onClick={() => onSeek(tc.id)}
            disabled={seeking !== null}
            className={`rounded-xl border p-4 text-left transition ${active ? 'border-brass-500 bg-brass-100' : 'border-ink-100 bg-white hover:border-plum-300 hover:shadow'} disabled:cursor-not-allowed`}
          >
            <div className="font-mono text-2xl font-semibold">{tc.id}</div>
            <div className="text-sm text-ink-600">{tc.label}</div>
            <div className="mt-2 flex items-center gap-1 text-xs text-ink-400">
              <SearchIcon className="h-3.5 w-3.5" /> {q?.waiting ?? 0} waiting
            </div>
          </button>
        )
      })}
    </div>
  )
}
