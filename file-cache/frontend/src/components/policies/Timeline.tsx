import { pct } from '@/lib/format'
import type { PolicyResult } from '@/types'
import { POLICY_COLOR, POLICY_LABEL } from './colors'

const W = 720
const H = 180
const PAD = 32

/** Request hit ratio per bucket of the trace; the dashed line marks the scan. */
export function Timeline({ results, scanAt, metric }: { results: PolicyResult[]; scanAt: number; metric: 'requestHitRatio' | 'byteHitRatio' }) {
  const total = results[0]?.requests ?? 1
  const x = (req: number) => PAD + ((W - 2 * PAD) * req) / total
  const y = (v: number) => H - PAD + 4 - (H - 2 * PAD) * v
  return (
    <div className="card p-4">
      <div className="card-title">{metric === 'requestHitRatio' ? 'Request' : 'Byte'} hit ratio over the trace</div>
      <svg viewBox={`0 0 ${W} ${H}`} className="mt-2 w-full" role="img" aria-label={`${metric} timeline`}>
        {[0, 0.25, 0.5, 0.75, 1].map((v) => (
          <g key={v}>
            <line x1={PAD} x2={W - PAD} y1={y(v)} y2={y(v)} stroke="#e2e8f0" />
            <text x={PAD - 6} y={y(v) + 3} textAnchor="end" fontSize="9" fill="#64748b">{pct(v, 0)}</text>
          </g>
        ))}
        <line x1={x(total * scanAt)} x2={x(total * scanAt)} y1={PAD - 8} y2={H - PAD + 4} stroke="#f59e0b" strokeDasharray="4 3" />
        <text x={x(total * scanAt) + 4} y={PAD - 10} fontSize="9" fill="#b45309">scan</text>
        {results.map((r) => (
          <polyline key={r.policy} fill="none" stroke={POLICY_COLOR[r.policy]} strokeWidth={r.policy === 'tinylfu' ? 2.5 : 1.5} points={r.timeline.map((p) => `${x(p.request)},${y(p[metric])}`).join(' ')} />
        ))}
      </svg>
      <div className="mt-1 flex flex-wrap gap-3 text-xs text-slate-600">
        {results.map((r) => (
          <span key={r.policy} className="flex items-center gap-1">
            <span className="inline-block h-2 w-4 rounded" style={{ background: POLICY_COLOR[r.policy] }} /> {POLICY_LABEL[r.policy]}
          </span>
        ))}
      </div>
    </div>
  )
}
