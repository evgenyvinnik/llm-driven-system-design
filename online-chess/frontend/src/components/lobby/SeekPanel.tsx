import { formatWait } from '@/lib/format'
import type { RangeParams, Ticket } from '@/types'

interface Props {
  ticket: Ticket
  params: RangeParams
  onCancel: () => void
}

/** The waiting seek: the accepted rating range, how long until it widens, and a bar showing it against the cap. */
export function SeekPanel({ ticket, params, onCancel }: Props) {
  const span = params.maxRange * 2
  const left = ((params.maxRange - ticket.range) / span) * 100
  const width = ((ticket.range * 2) / span) * 100
  return (
    <div data-testid="seek-range" className="card space-y-3 border-brass-300">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-semibold">
          Seeking a <span className="font-mono">{ticket.timeControl}</span> game
        </h2>
        <button type="button" className="btn-secondary" onClick={onCancel}>
          Cancel seek
        </button>
      </div>
      <p className="text-sm text-ink-600">
        Your rating <strong>{ticket.rating}</strong>. Accepting opponents rated{' '}
        <strong data-testid="seek-bounds">
          {ticket.minRating}–{ticket.maxRating}
        </strong>{' '}
        (±{ticket.range}) · waited {formatWait(ticket.waitedMs)}
      </p>
      <div className="relative h-6 rounded-full bg-ink-100" aria-label={`Accepted range ±${ticket.range} of a maximum ±${params.maxRange}`}>
        <div className="absolute inset-y-0 rounded-full bg-plum-300 transition-all duration-500" style={{ left: `${left}%`, width: `${width}%` }} />
        <div className="absolute inset-y-[-3px] left-1/2 w-1 -translate-x-1/2 rounded bg-ink-900" />
        <span className="absolute left-2 top-1 text-[10px] text-ink-400">−{params.maxRange}</span>
        <span className="absolute right-2 top-1 text-[10px] text-ink-400">+{params.maxRange}</span>
      </div>
      <p className="text-xs text-ink-400">
        {ticket.nextWidenInMs !== null
          ? `The range starts at ±${params.baseRange} and widens by ${params.stepRange} every ${params.stepMs / 1000} s; next widening in ${Math.ceil(ticket.nextWidenInMs / 1000)} s.`
          : `The range is at its maximum (±${params.maxRange}).`}{' '}
        A pairing needs each player inside the other's range.
      </p>
    </div>
  )
}
