import type { ExperimentResult } from '@/types'

interface Metric {
  label: string
  value: (r: ExperimentResult) => number | null
  format: (v: number) => string
  marker?: (r: ExperimentResult) => number | null
}

/** One horizontal bar per trial for a metric, with an optional marker (the trial's lower bound). */
export function ComparisonBars({ results, metric }: { results: ExperimentResult[]; metric: Metric }) {
  const values = results.map((r) => metric.value(r) ?? 0)
  const markers = results.map((r) => metric.marker?.(r) ?? 0)
  const max = Math.max(1e-9, ...values, ...markers) * 1.05
  return (
    <div className="space-y-1">
      <div className="text-xs font-semibold text-slate-600">{metric.label}</div>
      {results.map((r, i) => (
        <div key={r.trial} className="flex items-center gap-2 text-xs">
          <span className="w-44 shrink-0 truncate text-slate-600" title={r.label}>
            {r.label}
          </span>
          <div className="relative h-3 flex-1 rounded bg-slate-100">
            <div className={`h-3 rounded ${r.strategy === 'tree' ? 'bg-violet-500' : r.strategy === 'origin-only' ? 'bg-amber-500' : 'bg-teal-600'}`} style={{ width: `${(100 * values[i]) / max}%` }} />
            {markers[i] > 0 && <div className="absolute top-[-2px] h-4 w-0.5 bg-slate-900" style={{ left: `${(100 * markers[i]) / max}%` }} title="lower bound" />}
          </div>
          <span className="w-20 shrink-0 text-right font-mono">{metric.value(r) === null ? '—' : metric.format(values[i])}</span>
        </div>
      ))}
    </div>
  )
}
