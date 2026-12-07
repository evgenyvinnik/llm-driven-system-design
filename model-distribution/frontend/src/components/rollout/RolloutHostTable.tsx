import { Chip } from '@/components/shared/Chips'
import { ago, pct } from '@/lib/format'
import type { Rollout } from '@/types'

export function RolloutHostTable({ rollout }: { rollout: Rollout }) {
  return (
    <table className="w-full" aria-label="Rollout hosts">
      <thead className="border-b border-slate-200">
        <tr>
          <th className="th">Host</th>
          <th className="th">Wave</th>
          <th className="th">Status</th>
          <th className="th">From</th>
          <th className="th">Serving now</th>
          <th className="th">Health</th>
          <th className="th">Streak</th>
          <th className="th">Activated</th>
          <th className="th">Reason</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {rollout.hosts.map((h) => {
          const p = h.lastProbe
          return (
            <tr key={h.hostId}>
              <td className="td font-mono">{h.hostId}</td>
              <td className="td">{h.wave === 0 ? 'canary' : h.wave}</td>
              <td className="td">
                <Chip value={h.status} />
              </td>
              <td className="td font-mono text-xs">{h.fromVersion ?? '—'}</td>
              <td className="td font-mono text-xs">{p?.reachable === false ? 'unreachable' : (p?.version ?? '—')}</td>
              <td className="td text-xs">
                {p?.reachable ? (
                  <span className={p.healthy ? 'text-teal-700' : 'text-rose-800'}>
                    {p.available ? (p.healthy ? 'healthy' : 'unhealthy') : 'restarting'} · errors {pct(p.errorRate ?? 0)}
                  </span>
                ) : (
                  '—'
                )}
              </td>
              <td className="td num text-xs">
                +{h.healthyStreak} / −{h.unhealthyStreak}
              </td>
              <td className="td text-xs">{ago(h.activatedAt)}</td>
              <td className="td text-xs text-slate-500">{h.reason}</td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}
