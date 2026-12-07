import type { ReactNode } from 'react'

export function StatTile({ label, value, hint, tone = 'slate' }: { label: string; value: ReactNode; hint?: ReactNode; tone?: 'slate' | 'teal' | 'amber' | 'rose' }) {
  const tones = { slate: 'text-slate-900', teal: 'text-teal-700', amber: 'text-amber-700', rose: 'text-rose-800' }
  return (
    <div className="card p-3">
      <div className="panel-title">{label}</div>
      <div className={`mt-1 text-xl font-semibold tabular-nums ${tones[tone]}`}>{value}</div>
      {hint && <div className="mt-0.5 text-xs text-slate-500">{hint}</div>}
    </div>
  )
}
