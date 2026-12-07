import { clock } from '@/lib/format'
import type { EventItem } from '@/types'

const LOUD = new Set(['corrupt_chunk_rejected', 'peer_penalized', 'peer_banned', 'manifest_rejected', 'rollout_halted', 'host_lost', 'corrupt_on_disk', 'distribution_failed'])
const GOOD = new Set(['distribution_completed', 'rollout_completed', 'rollout_rolled_back', 'tracker_view_rebuilt', 'host_returned', 'download_resumed', 'experiment_completed'])

function describe(e: EventItem): string {
  const d = e.detail
  const parts: string[] = []
  for (const k of ['version', 'source', 'reporter', 'chunk', 'chunks', 'reason', 'strikes', 'wave', 'to', 'from', 'seconds', 'hostsReported', 'verifiedOnDisk', 'capMiBps', 'mode', 'label']) {
    if (d[k] !== undefined && d[k] !== null) parts.push(`${k} ${Array.isArray(d[k]) ? (d[k] as unknown[]).join(',') : String(d[k])}`)
  }
  return parts.join(' · ')
}

export function EventList({ events, empty = 'No events yet' }: { events: EventItem[]; empty?: string }) {
  if (events.length === 0) return <p className="text-sm text-slate-500">{empty}</p>
  return (
    <ul className="divide-y divide-slate-100 text-sm" aria-label="Events">
      {events.map((e) => (
        <li key={e.id} className="flex gap-2 py-1.5">
          <span className="w-16 shrink-0 font-mono text-xs text-slate-400">{clock(e.at)}</span>
          <span className={`shrink-0 font-medium ${LOUD.has(e.kind) ? 'text-rose-800' : GOOD.has(e.kind) ? 'text-teal-700' : 'text-slate-700'}`}>{e.kind.replace(/_/g, ' ')}</span>
          {e.hostId && <span className="shrink-0 font-mono text-xs text-slate-500">{e.hostId}</span>}
          <span className="truncate text-xs text-slate-500">{describe(e)}</span>
        </li>
      ))}
    </ul>
  )
}
