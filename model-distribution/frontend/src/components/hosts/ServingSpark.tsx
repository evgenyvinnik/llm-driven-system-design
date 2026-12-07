import type { ServingSample } from '@/types'

/** Last 30 s of a host's NIC: serving demand (dashed), served (teal) and distribution upload (amber). */
export function ServingSpark({ samples, nicBps }: { samples: ServingSample[]; nicBps: number }) {
  if (samples.length < 2) return <span className="text-xs text-slate-400">—</span>
  const W = 140
  const H = 28
  const x = (i: number) => (i / (samples.length - 1)) * W
  const y = (v: number) => H - (Math.min(v, nicBps) / nicBps) * H
  const line = (f: (s: ServingSample) => number) => samples.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(f(s)).toFixed(1)}`).join(' ')
  return (
    <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-label="Serving load">
      <path d={line((s) => s.demandBps)} fill="none" stroke="#94a3b8" strokeDasharray="3 2" />
      <path d={line((s) => s.servedBps)} fill="none" stroke="#0d9488" strokeWidth={1.5} />
      <path d={line((s) => s.distributionUpBps)} fill="none" stroke="#d97706" strokeWidth={1.5} />
    </svg>
  )
}
