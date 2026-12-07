import { Link } from '@tanstack/react-router'
import { Chip } from '@/components/shared/Chips'
import { Panel } from '@/components/shared/Panel'
import { bytes, seconds } from '@/lib/format'
import type { Experiment } from '@/types'
import { ComparisonBars } from './ComparisonBars'

export function ExperimentCard({ e }: { e: Experiment }) {
  const rs = e.results.filter((r) => r.summary)
  return (
    <Panel
      title={
        <span>
          {e.name} · {e.params.fileSizeMiB} MiB in {e.params.chunkKiB} KiB chunks
        </span>
      }
      right={<Chip value={e.status} />}
    >
      {e.status === 'running' && <p className="mb-2 text-sm text-slate-500">Running trial {e.currentTrial + 1} of {e.trials.length}: {e.trials[e.currentTrial]?.label}</p>}
      {rs.length > 0 && (
        <>
          <table className="mb-3 w-full" aria-label={`Results ${e.kind}`}>
            <thead className="border-b border-slate-200">
              <tr>
                <th className="th">Trial</th>
                <th className="th">All hosts done</th>
                <th className="th">Mean host</th>
                <th className="th">Slowest host</th>
                <th className="th">Origin egress</th>
                <th className="th">Cross-rack</th>
                <th className="th">Bound</th>
                <th className="th">Measured / bound</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rs.map((r) => {
                const s = r.summary!
                return (
                  <tr key={r.trial}>
                    <td className="td">
                      <Link to="/distributions/$id" params={{ id: r.distributionId }} className="text-accent-700 hover:underline">
                        {r.label}
                      </Link>
                    </td>
                    <td className="td num">{seconds(s.timeToAllCompleteS)}</td>
                    <td className="td num">{seconds(s.meanHostS)}</td>
                    <td className="td num">
                      {s.slowestHost ? `${s.slowestHost.id} ${seconds(s.slowestHost.seconds)}` : '—'}
                      {r.straggler && <span className="ml-1 text-xs text-amber-700">(straggler {r.straggler})</span>}
                    </td>
                    <td className="td num">{s.originCopies.toFixed(2)} copies</td>
                    <td className="td num">{bytes(s.crossRackBytes)}</td>
                    <td className="td num">{seconds(s.boundForStrategyS)}</td>
                    <td className="td num">{s.measuredOverBound?.toFixed(2)}×</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="grid gap-4 md:grid-cols-3">
            <ComparisonBars results={rs} metric={{ label: 'Time until every host is complete (bar: bound)', value: (r) => r.summary!.timeToAllCompleteS, format: (v) => seconds(v), marker: (r) => r.summary!.boundForStrategyS }} />
            <ComparisonBars results={rs} metric={{ label: 'Mean host completion', value: (r) => r.summary!.meanHostS, format: (v) => seconds(v) }} />
            <ComparisonBars results={rs} metric={{ label: 'Origin egress (copies of the file)', value: (r) => r.summary!.originCopies, format: (v) => v.toFixed(2) }} />
          </div>
        </>
      )}
    </Panel>
  )
}
