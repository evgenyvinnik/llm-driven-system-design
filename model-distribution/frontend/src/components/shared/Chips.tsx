const TONES: Record<string, string> = {
  running: 'bg-sky-100 text-sky-800',
  downloading: 'bg-sky-100 text-sky-800',
  activating: 'bg-sky-100 text-sky-800',
  completed: 'bg-teal-100 text-teal-800',
  verified: 'bg-indigo-100 text-indigo-800',
  staged: 'bg-violet-100 text-violet-800',
  active: 'bg-teal-100 text-teal-800',
  healthy: 'bg-teal-100 text-teal-800',
  live: 'bg-teal-100 text-teal-800',
  awaiting_promotion: 'bg-amber-100 text-amber-800',
  paused: 'bg-amber-100 text-amber-800',
  queued: 'bg-slate-100 text-slate-700',
  pending: 'bg-slate-100 text-slate-700',
  skipped: 'bg-slate-100 text-slate-600',
  unknown: 'bg-slate-100 text-slate-600',
  evicted: 'bg-slate-100 text-slate-600',
  rolling_back: 'bg-orange-100 text-orange-800',
  rolled_back: 'bg-orange-100 text-orange-800',
  halted: 'bg-rose-100 text-rose-800',
  failed: 'bg-rose-100 text-rose-800',
  rejected: 'bg-rose-100 text-rose-800',
  lost: 'bg-rose-100 text-rose-800',
  cancelled: 'bg-slate-200 text-slate-700',
}

/** Status chip. Rose, never red: the screenshot harness treats red as a login error. */
export function Chip({ value, title }: { value: string; title?: string }) {
  return (
    <span className={`chip ${TONES[value] ?? 'bg-slate-100 text-slate-700'}`} title={title}>
      {value.replace(/_/g, ' ')}
    </span>
  )
}
