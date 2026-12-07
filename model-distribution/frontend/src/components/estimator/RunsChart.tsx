import { seconds } from '@/lib/format'
import type { EstimatorRun } from '@/types'

/** Every finished local run: its measured time next to its own lower bound (log scale). */
export function RunsChart({ runs }: { runs: EstimatorRun[] }) {
  const rows = runs.filter((r) => r.measuredS && r.boundS).slice(0, 24).reverse()
  if (rows.length === 0) return <p className="text-sm text-slate-500">No finished runs yet.</p>
  const W = 900
  const rowH = 22
  const max = Math.max(...rows.map((r) => Math.max(r.measuredS!, r.originOnlyS ?? 0)))
  const min = Math.min(...rows.map((r) => r.boundS!)) / 2
  const x = (s: number) => 230 + ((W - 300) * Math.log(s / min)) / Math.log(max / min)
  return (
    <svg viewBox={`0 0 ${W} ${rows.length * rowH + 30}`} className="w-full" role="img" aria-label="Measured runs versus bounds">
      {[1, 10, 100, 1000].filter((t) => t > min && t < max).map((t) => (
        <g key={t}>
          <line x1={x(t)} x2={x(t)} y1={0} y2={rows.length * rowH} stroke="#e2e8f0" />
          <text x={x(t)} y={rows.length * rowH + 14} fontSize={10} textAnchor="middle" fill="#64748b">{t} s</text>
        </g>
      ))}
      {rows.map((r, i) => {
        const y = i * rowH + 4
        return (
          <g key={r.id}>
            <text x={0} y={y + 12} fontSize={11} fill="#334155">
              {r.version.slice(0, 14)} · {r.strategy}
              {r.seeding === 'few-fast' ? ' (few-fast)' : ''}
            </text>
            <rect x={x(min)} y={y + 4} width={x(r.boundS!) - x(min)} height={6} fill="#99f6e4" />
            <rect x={x(min)} y={y + 10} width={x(r.measuredS!) - x(min)} height={6} fill={r.strategy === 'tree' ? '#8b5cf6' : r.strategy === 'origin-only' ? '#f59e0b' : '#0d9488'} />
            {r.originOnlyS && r.strategy !== 'origin-only' && <circle cx={x(r.originOnlyS)} cy={y + 10} r={3} fill="#f59e0b" />}
            <text x={W - 64} y={y + 15} fontSize={10} fill="#0f172a" fontFamily="monospace">
              {seconds(r.measuredS)} / {(r.measuredS! / r.boundS!).toFixed(1)}×
            </text>
          </g>
        )
      })}
    </svg>
  )
}
