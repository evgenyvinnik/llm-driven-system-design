import { useCallback } from 'react'
import { seconds } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'
import type { Distribution } from '@/types'

const MiB = 1024 * 1024

/** Elapsed (or final) time against this run's lower bound and its origin-only time. */
export function BoundsBar({ d, elapsedS }: { d: Distribution; elapsedS: number }) {
  const p = d.params
  const fetcher = useCallback(
    () =>
      api.estimator({
        fileBytes: p.fileSize,
        hosts: p.hosts,
        originBps: p.originMiBps * MiB,
        hostDownBps: p.hostCapMiBps * MiB,
        hostUpBps: p.hostCapMiBps * MiB,
        rackLinkBps: p.rackLinkMiBps * MiB,
        chunkBytes: p.chunkSize,
      }),
    [p],
  )
  const { data } = usePolling(fetcher, 0)
  if (!data) return null
  const b = data.bounds
  const measured = d.summary?.timeToAllCompleteS ?? elapsedS
  const max = Math.max(b.originOnlySeconds, measured) * 1.05
  const bar = (label: string, s: number, color: string) => (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-40 shrink-0 text-slate-600">{label}</span>
      <div className="h-3 flex-1 rounded bg-slate-100">
        <div className="h-3 rounded" style={{ width: `${Math.max(0.5, (100 * s) / max)}%`, background: color }} />
      </div>
      <span className="w-16 shrink-0 text-right font-mono">{seconds(s)}</span>
    </div>
  )
  return (
    <div className="space-y-1" aria-label="Bounds versus measured">
      {bar('peer lower bound', b.peerLowerBoundSeconds, '#0d9488')}
      {bar(d.summary ? 'measured (all hosts)' : 'elapsed so far', measured, d.summary ? '#0f172a' : '#64748b')}
      {bar('origin only (N copies)', b.originOnlySeconds, '#f59e0b')}
      <p className="text-xs text-slate-500">
        Bound binds on {b.binding}; origin-only is {b.speedup.toFixed(0)}× slower than the peer bound.
      </p>
    </div>
  )
}
