import { Chip } from '@/components/shared/Chips'
import { ago, bytes } from '@/lib/format'
import type { FillSummary } from '@/types'

function Progress({ f }: { f: FillSummary }) {
  const w = (x: number) => `${Math.min(100, (x / Math.max(1, f.size)) * 100)}%`
  return (
    <div className="relative h-2 w-32 overflow-hidden rounded-full bg-slate-100" title={`${bytes(f.verifiedBytes)} verified of ${bytes(f.bytesWritten)} written`}>
      <div className="absolute inset-y-0 left-0 bg-cyan-200" style={{ width: w(f.bytesWritten) }} />
      <div className="absolute inset-y-0 left-0 bg-cyan-600" style={{ width: w(f.verifiedBytes) }} />
    </div>
  )
}

export function FillsTable({ inFlight, recent }: { inFlight: FillSummary[]; recent: FillSummary[] }) {
  const rows = [...inFlight, ...recent.filter((r) => !inFlight.some((f) => f.id === r.id))].slice(0, 14)
  return (
    <div className="card overflow-x-auto">
      <div className="flex items-baseline justify-between border-b border-slate-100 px-4 py-2.5">
        <span className="card-title">Fills</span>
        <span className="text-xs text-slate-500">one origin download per file version; every other reader coalesces onto it</span>
      </div>
      <table className="w-full" aria-label="Fills">
        <thead className="bg-slate-50">
          <tr>
            {['File', 'Node', 'State', 'Progress (verified)', 'Readers', 'Coalesced', 'Admission', 'Verified by', 'When'].map((h) => (
              <th key={h} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.length === 0 && (
            <tr>
              <td className="td text-slate-500" colSpan={9}>No fills yet.</td>
            </tr>
          )}
          {rows.map((f) => (
            <tr key={f.id}>
              <td className="td max-w-[260px] truncate font-mono text-xs" title={f.key}>{f.ns}/{f.path}</td>
              <td className="td whitespace-nowrap font-mono text-xs">{f.node}</td>
              <td className="td">
                {f.state === 'running' ? <Chip tone="cyan">filling</Chip> : f.state === 'committed' ? <Chip tone="green">committed</Chip> : <Chip tone="rose" title={f.error ?? ''}>failed: {f.failReason}</Chip>}
              </td>
              <td className="td">
                <div className="flex items-center gap-2">
                  <Progress f={f} />
                  <span className="text-xs tabular-nums text-slate-500">{bytes(f.state === 'committed' ? f.size : f.verifiedBytes)} / {bytes(f.size)}</span>
                </div>
              </td>
              <td className="td tabular-nums">{f.readers}</td>
              <td className="td tabular-nums">{f.coalesced > 0 ? <Chip tone="cyan">+{f.coalesced}</Chip> : 0}</td>
              <td className="td">{f.admitted ? <Chip tone="green">admitted</Chip> : <Chip tone="slate">bypass</Chip>}</td>
              <td className="td text-xs text-slate-500">{f.verifiedBy}</td>
              <td className="td text-xs text-slate-500">{f.state === 'running' ? `started ${ago(f.startedAt)}` : ago(f.finishedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
