import { Link, createFileRoute } from '@tanstack/react-router'
import { StartRolloutForm } from '@/components/forms/StartRolloutForm'
import { Chip } from '@/components/shared/Chips'
import { Panel } from '@/components/shared/Panel'
import { ago } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/rollouts/')({ component: Rollouts })

function Rollouts() {
  const { data } = usePolling(api.rollouts, 2000)
  const { data: rel } = usePolling(api.releases, 0)
  return (
    <main className="page">
      <Panel title="Start a rollout">
        <p className="mb-3 text-sm text-slate-600">
          A rollout activates a version that is already on the hosts. It goes in waves, a single canary first, with health checks on every host, at most N hosts unavailable at once, an automatic halt when health fails, and a rollback to each host&apos;s previous version, which is still staged on its disk.
        </p>
        {rel && <StartRolloutForm releases={rel.releases} />}
      </Panel>
      <Panel title="Rollouts">
        <table className="w-full" aria-label="Rollouts">
          <thead className="border-b border-slate-200">
            <tr>
              <th className="th">Version</th>
              <th className="th">Status</th>
              <th className="th">Waves</th>
              <th className="th">Max unavailable (seen)</th>
              <th className="th">Halt reason</th>
              <th className="th">Started</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {(data?.rollouts ?? []).map((r) => (
              <tr key={r.id}>
                <td className="td font-mono">
                  <Link to="/rollouts/$id" params={{ id: r.id }} className="text-accent-700 hover:underline">
                    {r.version}
                  </Link>
                </td>
                <td className="td">
                  <Chip value={r.status} />
                </td>
                <td className="td text-xs">{r.waves.map((w) => w.length).join(' → ')}</td>
                <td className="td num">
                  {r.policy.maxUnavailable} ({r.maxUnavailableObserved})
                </td>
                <td className="td text-xs text-rose-800">{r.haltedReason}</td>
                <td className="td text-xs">{ago(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </main>
  )
}
