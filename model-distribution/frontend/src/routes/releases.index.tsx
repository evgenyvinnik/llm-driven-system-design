import { Link, createFileRoute } from '@tanstack/react-router'
import { CreateReleaseForm } from '@/components/forms/CreateReleaseForm'
import { Panel } from '@/components/shared/Panel'
import { ago, bytes } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/releases/')({ component: Releases })

function Releases() {
  const { data } = usePolling(api.releases, 3000)
  return (
    <main className="page">
      <Panel title="New release">
        <p className="mb-3 text-sm text-slate-600">The release service builds the payload, hashes every chunk and signs the manifest with its Ed25519 key. Hosts check that signature against a pinned key before they fetch anything.</p>
        <CreateReleaseForm />
      </Panel>
      <Panel title="Releases">
        <table className="w-full" aria-label="Releases">
          <thead className="border-b border-slate-200">
            <tr>
              <th className="th">Version</th>
              <th className="th">Size</th>
              <th className="th">Chunks</th>
              <th className="th">Root hash</th>
              <th className="th">Distributions</th>
              <th className="th">Serving on</th>
              <th className="th">Notes</th>
              <th className="th">Created</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {(data?.releases ?? []).map((r) => (
              <tr key={r.id}>
                <td className="td font-mono">
                  <Link to="/releases/$version" params={{ version: r.version }} className="text-accent-700 hover:underline">
                    {r.version}
                  </Link>
                </td>
                <td className="td num">{bytes(r.fileSize)}</td>
                <td className="td num">
                  {r.chunkCount} × {bytes(r.chunkSize)}
                </td>
                <td className="td font-mono text-xs">{r.rootHash.slice(0, 16)}…</td>
                <td className="td num">{r.distributions}</td>
                <td className="td num">{r.activeHosts} hosts</td>
                <td className="td text-xs">{r.healthFaultRate ? <span className="text-rose-800">deliberately unhealthy</span> : r.notes}</td>
                <td className="td text-xs">{ago(r.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
    </main>
  )
}
