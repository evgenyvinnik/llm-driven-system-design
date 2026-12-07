import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { Chip } from '@/components/shared/Chips'
import { Panel } from '@/components/shared/Panel'
import { ago, seconds } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/distributions/')({ component: Distributions })

function Distributions() {
  const [kind, setKind] = useState('release')
  const { data } = usePolling(() => api.distributions(kind), 2000)
  return (
    <main className="page">
      <Panel
        title="Distributions"
        right={
          <select className="input w-40" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind">
            <option value="release">releases</option>
            <option value="experiment">experiment trials</option>
            <option value="all">all</option>
          </select>
        }
      >
        <table className="w-full" aria-label="Distributions">
          <thead className="border-b border-slate-200">
            <tr>
              <th className="th">Version</th>
              <th className="th">Status</th>
              <th className="th">Strategy</th>
              <th className="th">Hosts</th>
              <th className="th">All done in</th>
              <th className="th">Bound</th>
              <th className="th">Origin egress</th>
              <th className="th">Lost / corrupt</th>
              <th className="th">Started</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {(data?.distributions ?? []).map((d) => {
              const s = d.summary
              return (
                <tr key={d.id}>
                  <td className="td font-mono">
                    <Link to="/distributions/$id" params={{ id: d.id }} className="text-accent-700 hover:underline">
                      {d.version}
                    </Link>
                    {d.forgedManifest && <span className="ml-1 text-xs text-rose-800">forged</span>}
                  </td>
                  <td className="td">
                    <Chip value={d.status} title={s?.reason} />
                  </td>
                  <td className="td text-xs">
                    {d.strategy} · {d.seeding}
                  </td>
                  <td className="td num">{s ? `${s.hostsCompleted}/${d.params.hosts}` : d.params.hosts}</td>
                  <td className="td num">{seconds(s?.timeToAllCompleteS)}</td>
                  <td className="td num">{seconds(s?.boundForStrategyS)}</td>
                  <td className="td num">{s?.originCopies !== undefined ? `${s.originCopies.toFixed(2)} copies` : '—'}</td>
                  <td className="td text-xs">{s ? `${s.hostsLost?.join(',') || '—'} / ${s.corruptRejected ?? 0}` : (s ?? '—')}</td>
                  <td className="td text-xs">{ago(d.startedAt)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </Panel>
    </main>
  )
}
