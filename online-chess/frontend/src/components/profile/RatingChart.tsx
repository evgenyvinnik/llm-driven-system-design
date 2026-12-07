import type { Profile } from '@/types'

const COLORS: Record<string, string> = { bullet: '#d4a12f', blitz: '#76668f', rapid: '#0f766e', classical: '#be185d' }

/** Rating after each rated game, one line per category. */
export function RatingChart({ history }: { history: Profile['history'] }) {
  const W = 720
  const H = 240
  const pad = { l: 44, r: 12, t: 12, b: 28 }
  if (history.length === 0) return <p className="py-8 text-center text-sm text-ink-400">No rated games yet</p>
  const times = history.map((h) => new Date(h.at).getTime())
  const values = history.flatMap((h) => [h.before, h.after])
  const t0 = Math.min(...times)
  const t1 = Math.max(...times, t0 + 1)
  const v0 = Math.floor((Math.min(...values) - 20) / 50) * 50
  const v1 = Math.ceil((Math.max(...values) + 20) / 50) * 50
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0)) * (W - pad.l - pad.r)
  const y = (v: number) => pad.t + (1 - (v - v0) / (v1 - v0)) * (H - pad.t - pad.b)
  const categories = [...new Set(history.map((h) => h.category))]
  const ticks: number[] = []
  for (let v = v0; v <= v1; v += 50) ticks.push(v)

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Rating history">
        {ticks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="#ebe7f0" />
            <text x={pad.l - 6} y={y(v) + 4} fontSize={11} textAnchor="end" fill="#8f84a3">
              {v}
            </text>
          </g>
        ))}
        {categories.map((cat) => {
          const pts = history.filter((h) => h.category === cat)
          const d = pts.map((h, i) => `${i === 0 ? 'M' : 'L'}${x(new Date(h.at).getTime()).toFixed(1)},${y(h.after).toFixed(1)}`).join(' ')
          return (
            <g key={cat}>
              <path d={d} fill="none" stroke={COLORS[cat] ?? '#4f4563'} strokeWidth={2.5} strokeLinejoin="round" />
              {pts.map((h) => (
                <circle key={h.gameId} cx={x(new Date(h.at).getTime())} cy={y(h.after)} r={3.2} fill={COLORS[cat] ?? '#4f4563'}>
                  <title>{`${cat} ${h.before} → ${h.after}`}</title>
                </circle>
              ))}
            </g>
          )
        })}
        <text x={pad.l} y={H - 8} fontSize={11} fill="#8f84a3">
          {new Date(t0).toLocaleDateString()}
        </text>
        <text x={W - pad.r} y={H - 8} fontSize={11} fill="#8f84a3" textAnchor="end">
          {new Date(t1).toLocaleDateString()}
        </text>
      </svg>
      <div className="mt-2 flex gap-4 text-xs">
        {categories.map((c) => (
          <span key={c} className="flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: COLORS[c] }} /> {c}
          </span>
        ))}
      </div>
    </div>
  )
}
