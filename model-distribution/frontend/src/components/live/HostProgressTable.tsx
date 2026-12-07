import { Chip } from '@/components/shared/Chips'
import { bytes, rate, seconds } from '@/lib/format'
import type { LiveView } from '@/types'

export function HostProgressTable({ live }: { live: LiveView }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full" aria-label="Host progress">
        <thead className="border-b border-slate-200">
          <tr>
            <th className="th">Host</th>
            <th className="th">State</th>
            <th className="th w-48">Progress</th>
            <th className="th">Down</th>
            <th className="th">Up</th>
            <th className="th">Cap</th>
            <th className="th">From origin / rack / other racks</th>
            <th className="th">Notes</th>
            <th className="th">Done</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {live.hosts.map((h) => {
            const p = live.chunkCount > 0 ? h.haveCount / live.chunkCount : 0
            const done = h.completedAt ? (h.completedAt - live.startedAt) / 1000 : null
            const notes = [h.slowed && 'straggler', h.banned && 'banned', h.strikes > 0 && `${h.strikes} strikes`, h.corruptRejected > 0 && `${h.corruptRejected} corrupt rejected`, h.resumedChunks > 0 && `resumed ${h.resumedChunks}`, live.seeds.includes(h.id) && 'seed'].filter(Boolean)
            return (
              <tr key={h.id} className={h.live ? '' : 'bg-rose-50/40'}>
                <td className="td font-mono">
                  {h.id} <span className="text-xs text-slate-400">{h.rack}</span>
                </td>
                <td className="td">
                  <Chip value={h.live ? h.state : 'lost'} />
                </td>
                <td className="td">
                  <div className="h-2 w-full rounded bg-slate-100">
                    <div className="h-2 rounded bg-teal-600" style={{ width: `${Math.round(p * 100)}%` }} />
                  </div>
                  <div className="text-xs text-slate-500 num">
                    {h.haveCount}/{live.chunkCount}
                  </div>
                </td>
                <td className="td num">{rate(h.downBps)}</td>
                <td className="td num">{rate(h.upBps)}</td>
                <td className="td num">{h.capMiBps} MiB/s</td>
                <td className="td num text-xs">
                  {bytes(h.bytesFromOrigin)} / {bytes(h.bytesSameRack)} / {bytes(h.bytesCrossRack)}
                </td>
                <td className="td text-xs text-amber-800">{notes.join(' · ')}</td>
                <td className="td num">{seconds(done)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
