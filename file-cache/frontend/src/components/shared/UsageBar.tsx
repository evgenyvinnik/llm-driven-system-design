/** Disk used against the budget, with the high and low watermarks marked. */
export function UsageBar({ used, budget, pending = 0, high, low }: { used: number; budget: number; pending?: number; high?: number; low?: number }) {
  const w = (x: number) => `${Math.min(100, Math.max(0, (x / Math.max(1, budget)) * 100))}%`
  return (
    <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-slate-100" role="img" aria-label="disk usage">
      <div className="absolute inset-y-0 left-0 bg-accent-500" style={{ width: w(used - pending) }} />
      {pending > 0 && <div className="absolute inset-y-0 bg-amber-400" style={{ left: w(used - pending), width: w(pending) }} title="evicted, still being read" />}
      {high !== undefined && <div className="absolute inset-y-0 w-px bg-slate-500" style={{ left: w(high) }} title="high watermark" />}
      {low !== undefined && <div className="absolute inset-y-0 w-px bg-slate-400" style={{ left: w(low) }} title="low watermark" />}
    </div>
  )
}
