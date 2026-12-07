import { StatTile } from '@/components/shared/StatTile'
import { UsageBar } from '@/components/shared/UsageBar'
import { bytes, num, pct } from '@/lib/format'
import type { Totals } from '@/types'

export function TotalsTiles({ t }: { t: Totals }) {
  const coalescing = t.inFlight.reduce((a, f) => a + f.coalesced, 0)
  return (
    <section aria-label="Fleet totals" className="grid grid-cols-2 gap-3 lg:grid-cols-6">
      <StatTile label="Request hit ratio" value={pct(t.requestHitRatio)} sub={`${num(t.servedRequests)} served`} tone="good" />
      <StatTile label="Byte hit ratio" value={pct(t.byteHitRatio)} sub={`${bytes(t.servedBytes)} served`} tone="good" />
      <StatTile label="Origin bytes saved" value={bytes(t.originBytesSaved)} sub={`${bytes(t.originBytes)} fetched in ${num(t.originFetches)} fills`} />
      <StatTile label="Fills in flight" value={t.inFlight.length} sub={`${coalescing} coalesced waiters now · ${num(t.coalescedWaiters)} total`} />
      <StatTile label="Stale / denied" value={`${num(t.requests.STALE)} / ${num(t.requests.DENIED)}`} sub={`${num(t.staleRefused)} stale refused by policy`} tone={t.requests.DENIED > 0 ? 'warn' : 'default'} />
      <div className="card px-4 py-3">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Disk used / budget</div>
        <div className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">{pct(t.disk.usedBytes / Math.max(1, t.disk.budgetBytes), 0)}</div>
        <div className="mt-1.5">
          <UsageBar used={t.disk.usedBytes} budget={t.disk.budgetBytes} pending={t.disk.pendingFreeBytes} />
        </div>
        <div className="mt-1 text-xs text-slate-500">
          {bytes(t.disk.usedBytes)} of {bytes(t.disk.budgetBytes)}
          {t.disk.pendingFreeBytes > 0 && ` · ${bytes(t.disk.pendingFreeBytes)} pending free`}
        </div>
      </div>
    </section>
  )
}
