import { CacheChip, Chip } from '@/components/shared/Chips'
import { bytes, time } from '@/lib/format'
import type { AccessRecord } from '@/types'

export function ReadsTable({ records }: { records: AccessRecord[] }) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full" aria-label="Recent reads">
        <thead className="bg-slate-50">
          <tr>
            {['Time', 'User', 'File', 'HTTP', 'Cache', 'Bytes', 'Node', 'Policy (X-Cache-Policy)', 'Detail'].map((h) => (
              <th key={h} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {records.length === 0 && (
            <tr>
              <td className="td text-slate-500" colSpan={9}>No reads yet.</td>
            </tr>
          )}
          {records.map((r, i) => (
            <tr key={`${r.node}-${r.ts}-${i}`} className={r.cache === 'DENIED' ? 'bg-rose-50/40' : r.cache === 'STALE' ? 'bg-amber-50/40' : undefined}>
              <td className="td whitespace-nowrap text-xs text-slate-500">{time(r.ts)}</td>
              <td className="td whitespace-nowrap text-xs">
                {r.user} <span className="text-slate-400">({r.tenant})</span>
              </td>
              <td className="td max-w-[260px] truncate font-mono text-xs" title={r.key ?? ''}>
                {r.ns}/{r.path}
                {r.range && <span className="ml-1 text-slate-400">{r.range}</span>}
              </td>
              <td className="td tabular-nums">{r.status}</td>
              <td className="td whitespace-nowrap">
                <CacheChip status={r.cache} />
                {r.admission === 'bypass' && <span className="ml-1"><Chip tone="slate">bypass</Chip></span>}
              </td>
              <td className="td whitespace-nowrap tabular-nums text-xs">{bytes(r.bytes)}{r.aborted && <span className="text-amber-700"> (cut)</span>}</td>
              <td className="td whitespace-nowrap font-mono text-xs">{r.node}</td>
              <td className="td whitespace-nowrap font-mono text-[11px] text-slate-500">{r.policy ?? '—'}</td>
              <td className="td max-w-[280px] text-xs text-slate-600">
                {r.staleSeconds !== null && <span className="text-amber-700">stale by {r.staleSeconds}s · </span>}
                {r.detail ?? ''}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
