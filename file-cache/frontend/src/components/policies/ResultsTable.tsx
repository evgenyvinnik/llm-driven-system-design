import { Chip } from '@/components/shared/Chips'
import { num, pct } from '@/lib/format'
import type { PolicyResult } from '@/types'
import { POLICY_COLOR, POLICY_LABEL } from './colors'

function Bar({ value, best, color }: { value: number; best: boolean; color: string }) {
  return (
    <div className="flex items-center gap-2">
      <div className="h-2 w-28 overflow-hidden rounded-full bg-slate-100">
        <div className="h-full rounded-full" style={{ width: `${value * 100}%`, background: color }} />
      </div>
      <span className={`tabular-nums ${best ? 'font-semibold text-slate-900' : 'text-slate-600'}`}>{pct(value)}</span>
    </div>
  )
}

export function ResultsTable({ results }: { results: PolicyResult[] }) {
  const best = (k: keyof PolicyResult) => Math.max(...results.map((r) => r[k] as number))
  const cols: [keyof PolicyResult, string][] = [
    ['requestHitRatio', 'Request hit ratio'],
    ['byteHitRatio', 'Byte hit ratio'],
    ['postScanRequestHitRatio', 'Req hit after scan'],
    ['postScanByteHitRatio', 'Byte hit after scan'],
    ['hotSetRetained', 'Hot set kept through scan'],
  ]
  return (
    <div className="card overflow-x-auto">
      <table className="w-full" aria-label="Policy comparison">
        <thead className="bg-slate-50">
          <tr>
            <th className="th">Policy</th>
            {cols.map(([, l]) => (
              <th key={l} className="th">{l}</th>
            ))}
            <th className="th">Rejected admissions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {results.map((r) => (
            <tr key={r.policy}>
              <td className="td font-medium">
                <span className="mr-2 inline-block h-2.5 w-2.5 rounded-full" style={{ background: POLICY_COLOR[r.policy] }} />
                {POLICY_LABEL[r.policy] ?? r.policy}
                {r.policy === 'tinylfu' && <span className="ml-2"><Chip tone="cyan">nodes run this</Chip></span>}
              </td>
              {cols.map(([k]) => (
                <td key={k} className="td">
                  <Bar value={r[k] as number} best={r[k] === best(k)} color={POLICY_COLOR[r.policy]} />
                </td>
              ))}
              <td className="td tabular-nums">{num(r.rejectedAdmissions)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
