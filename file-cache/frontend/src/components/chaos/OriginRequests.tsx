import { Chip } from '@/components/shared/Chips'
import { bytes, time } from '@/lib/format'
import type { OriginRequest } from '@/types'

export function OriginRequests({ recent }: { recent: OriginRequest[] }) {
  return (
    <div className="card overflow-x-auto">
      <div className="border-b border-slate-100 px-4 py-2.5 card-title">Recent origin requests (only cache nodes reach the origin)</div>
      <table className="w-full" aria-label="Origin requests">
        <thead className="bg-slate-50">
          <tr>
            {['Time', 'Method', 'Object', 'Status', 'Bytes', 'Duration', 'Fault'].map((h) => (
              <th key={h} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {recent.map((r, i) => (
            <tr key={`${r.ts}-${i}`}>
              <td className="td text-xs text-slate-500">{time(r.ts)}</td>
              <td className="td text-xs">{r.method}</td>
              <td className="td max-w-[320px] truncate font-mono text-xs">{r.path}</td>
              <td className="td tabular-nums">{r.status === 0 ? 'dropped' : r.status}</td>
              <td className="td tabular-nums text-xs">{bytes(r.bytes)}</td>
              <td className="td tabular-nums text-xs">{r.durationMs} ms</td>
              <td className="td">{r.chaos ? <Chip tone="amber">{r.chaos}</Chip> : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
