import { Chip } from '@/components/shared/Chips'
import { UsageBar } from '@/components/shared/UsageBar'
import { ago, bytes, num, pct } from '@/lib/format'
import type { NodeRow } from '@/types'

export function NodesTable({ nodes }: { nodes: NodeRow[] }) {
  return (
    <div className="card overflow-x-auto">
      <div className="border-b border-slate-100 px-4 py-2.5 card-title">Cache nodes</div>
      <table className="w-full" aria-label="Cache nodes">
        <thead className="bg-slate-50">
          <tr>
            {['Node', 'Status', 'Ring share', 'Requests', 'Req hit', 'Byte hit', 'Disk (used / budget)', 'Entries', 'Fills', 'Readers', 'Origin', 'ACL', 'Last recovery'].map((h) => (
              <th key={h} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {nodes.map((n) => {
            const s = n.stats
            return (
              <tr key={n.id}>
                <td className="td whitespace-nowrap font-mono font-medium">{n.id}</td>
                <td className="td">
                  {n.alive && n.reachable ? <Chip tone="green">up</Chip> : <Chip tone="rose" title={n.error ?? ''}>down</Chip>}
                  {s && <span className="ml-1 text-xs text-slate-500">{s.node.policy}</span>}
                </td>
                <td className="td tabular-nums">{n.inRing ? pct(n.share, 0) : '—'}</td>
                <td className="td tabular-nums">{s ? num(s.ratios.servedRequests) : '—'}</td>
                <td className="td tabular-nums">{s ? pct(s.ratios.requestHitRatio) : '—'}</td>
                <td className="td tabular-nums">{s ? pct(s.ratios.byteHitRatio) : '—'}</td>
                <td className="td min-w-[180px]">
                  {s ? (
                    <>
                      <UsageBar used={s.disk.usedBytes} budget={s.node.budgetBytes} pending={s.disk.pendingFreeBytes} high={s.node.highBytes} low={s.node.lowBytes} />
                      <div className="mt-0.5 text-xs text-slate-500">
                        {bytes(s.disk.usedBytes)} / {bytes(s.node.budgetBytes)}
                        {s.disk.pendingFreeBytes > 0 && <span className="text-amber-700"> · {bytes(s.disk.pendingFreeBytes)} pending</span>}
                      </div>
                    </>
                  ) : (
                    '—'
                  )}
                </td>
                <td className="td tabular-nums">{s ? `${s.disk.entries}${s.disk.pinnedEntries ? ` (${s.disk.pinnedEntries} pinned)` : ''}` : '—'}</td>
                <td className="td tabular-nums">{s ? `${s.fills.inFlight.length} now · ${s.fills.committed} ok` : '—'}</td>
                <td className="td tabular-nums">{s ? s.activeReaders : '—'}</td>
                <td className="td text-xs">{s ? `${s.origin.activeDownloads}/${s.origin.concurrencyLimit} active · ${s.origin.queuedDownloads} queued` : '—'}</td>
                <td className="td tabular-nums">{s?.acl ? `v${s.acl.version}` : '—'}</td>
                <td className="td text-xs text-slate-500">
                  {s ? `${ago(s.recovery.at)} · ${s.recovery.tempFilesRemoved} temp, ${s.recovery.orphanFilesRemoved} orphans removed` : '—'}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
