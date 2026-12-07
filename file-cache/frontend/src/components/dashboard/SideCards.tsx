import { Chip } from '@/components/shared/Chips'
import { ago, bytes, num, pct } from '@/lib/format'
import type { OriginInfo, RingInfo, Totals } from '@/types'

const REASONS: [string, string][] = [
  ['capacity', 'above high watermark'],
  ['admission', 'made room for an admitted file'],
  ['superseded', 'older version of a changed file'],
  ['manual', 'evicted by an admin'],
]

export function EvictionsCard({ t }: { t: Totals }) {
  const failed = Object.entries(t.fillsFailed)
  return (
    <div className="card p-4" aria-label="Evictions">
      <div className="card-title">Evictions by reason</div>
      <dl className="mt-2 space-y-1.5 text-sm">
        {REASONS.map(([k, label]) => (
          <div key={k} className="flex justify-between gap-2">
            <dt className="text-slate-600">
              <span className="font-medium text-slate-800">{k}</span> <span className="text-xs text-slate-400">{label}</span>
            </dt>
            <dd className="tabular-nums">{num(t.evictions[k] ?? 0)}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-2 border-t border-slate-100 pt-1.5">
          <dt className="text-slate-600">rejected by the admission filter</dt>
          <dd className="tabular-nums">{num(t.admissionRejected)}</dd>
        </div>
        <div className="flex justify-between gap-2">
          <dt className="text-slate-600">fills failed verification or download</dt>
          <dd className="tabular-nums">{failed.length ? failed.map(([k, v]) => `${k} ${v}`).join(', ') : 0}</dd>
        </div>
      </dl>
    </div>
  )
}

export function RingCard({ ring, origin }: { ring: RingInfo; origin: OriginInfo }) {
  const armed = origin.chaos?.switches.filter((s) => s.remaining > 0) ?? []
  return (
    <div className="card p-4" aria-label="Ring">
      <div className="card-title">Ring and origin</div>
      <div className="mt-2 flex flex-wrap gap-2">
        {ring.nodes.map((n) => (
          <Chip key={n.id} tone={!n.alive ? 'rose' : n.suspect ? 'amber' : 'green'}>
            {n.id} {n.inRing ? pct(ring.shares[n.id] ?? 0, 0) : 'out'} {n.suspect && '· suspect'}
          </Chip>
        ))}
      </div>
      <div className="mt-2 text-xs text-slate-500">
        {ring.vnodes} vnodes per node · {num(ring.routed)} routed by this API · {num(ring.failovers)} failovers
      </div>
      <ul className="mt-2 max-h-24 space-y-0.5 overflow-hidden text-xs text-slate-600">
        {ring.events.slice(0, 5).map((e, i) => (
          <li key={i}>
            {ago(e.ts)}: <span className="font-mono">{e.node}</span> {e.type}
          </li>
        ))}
      </ul>
      <div className="mt-3 border-t border-slate-100 pt-2 text-sm">
        {origin.reachable && origin.chaos && origin.stats ? (
          <>
            <div className="text-slate-700">
              Origin: {origin.chaos.latencyMs} ms to first byte, {origin.chaos.bandwidthBps ? `${bytes(origin.chaos.bandwidthBps)}/s per stream` : 'no bandwidth cap'}
            </div>
            <div className="text-xs text-slate-500">
              {num(origin.stats.bodyFetches)} body fetches · {num(origin.stats.notModified)} × 304 · {bytes(origin.stats.bytesSent)} sent
            </div>
            {armed.length > 0 && (
              <div className="mt-1 flex flex-wrap gap-1">
                {armed.map((s) => (
                  <Chip key={s.name} tone="amber">
                    {s.name} ×{s.remaining > 9999 ? '∞' : s.remaining}
                    {s.pathFilter ? ` on ${s.pathFilter}` : ''}
                  </Chip>
                ))}
              </div>
            )}
          </>
        ) : (
          <Chip tone="rose">origin unreachable</Chip>
        )}
      </div>
    </div>
  )
}
