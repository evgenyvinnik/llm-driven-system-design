import { Link, createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { StartDistributionForm } from '@/components/forms/StartDistributionForm'
import { StartRolloutForm } from '@/components/forms/StartRolloutForm'
import { CheckIcon, AlertIcon } from '@/components/icons'
import { Chip } from '@/components/shared/Chips'
import { Loading } from '@/components/shared/Loading'
import { Panel } from '@/components/shared/Panel'
import { ago, bytes } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/releases/$version')({ component: ReleasePage })

function ReleasePage() {
  const { version } = Route.useParams()
  const { data } = usePolling(useCallback(() => api.release(version), [version]), 3000)
  if (!data) return <Loading />
  const { release: r, envelope, verification } = data
  const m = envelope.manifest
  return (
    <main className="page" data-testid="release">
      <h1 className="text-lg font-semibold">
        Release <span className="font-mono">{r.version}</span>
      </h1>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Signed manifest" className="xl:col-span-2">
          <div className={`mb-3 flex items-center gap-2 rounded-md p-2 text-sm ${verification.ok ? 'bg-teal-50 text-teal-900' : 'bg-rose-50/60 text-rose-900'}`} aria-label="Signature check">
            {verification.ok ? <CheckIcon className="h-4 w-4" /> : <AlertIcon className="h-4 w-4" />}
            {verification.ok ? 'Signature verifies against the pinned release key; root hash matches the chunk list.' : `Signature check failed: ${verification.reason}`}
          </div>
          <dl className="grid grid-cols-[10rem_1fr] gap-x-3 gap-y-1 text-sm">
            <dt className="text-slate-500">Key id</dt>
            <dd className="font-mono">{envelope.keyId}</dd>
            <dt className="text-slate-500">Public key (pinned)</dt>
            <dd className="break-all font-mono text-xs">{verification.publicKey}</dd>
            <dt className="text-slate-500">Signature (Ed25519)</dt>
            <dd className="break-all font-mono text-xs">{envelope.signature}</dd>
            <dt className="text-slate-500">Root hash</dt>
            <dd className="break-all font-mono text-xs">{m.rootHash}</dd>
            <dt className="text-slate-500">Payload</dt>
            <dd>
              {bytes(r.fileSize)} in {r.chunkCount} chunks of {bytes(r.chunkSize)}, created {ago(m.createdAt)}
            </dd>
            <dt className="text-slate-500">Health fault</dt>
            <dd>{m.metadata.healthFault ? <span className="text-rose-800">{Math.round(m.metadata.healthFault.errorRate * 100)}% error rate after activation (demo)</span> : 'none'}</dd>
          </dl>
          <div className="mt-3 max-h-72 overflow-y-auto rounded border border-slate-100">
            <table className="w-full" aria-label="Chunks">
              <thead className="sticky top-0 bg-white">
                <tr>
                  <th className="th">#</th>
                  <th className="th">Size</th>
                  <th className="th">SHA-256</th>
                </tr>
              </thead>
              <tbody className="font-mono text-xs">
                {m.chunks.map((c) => (
                  <tr key={c.index} className="border-t border-slate-50">
                    <td className="px-3 py-0.5">{c.index}</td>
                    <td className="px-3 py-0.5">{c.size}</td>
                    <td className="px-3 py-0.5 text-slate-600">{c.sha256}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
        <div className="space-y-4">
          <Panel title="Host states for this version">
            <div className="flex flex-wrap gap-2 text-sm">
              {Object.entries(data.hostStates).map(([state, n]) => (
                <span key={state} className="flex items-center gap-1">
                  <Chip value={state} /> {n}
                </span>
              ))}
              {Object.keys(data.hostStates).length === 0 && <span className="text-slate-500">not on any host yet</span>}
            </div>
          </Panel>
          <Panel title="Distribute">
            <StartDistributionForm versions={[r.version]} initial={r.version} />
          </Panel>
          <Panel title="Activate (rollout)">
            <StartRolloutForm releases={[r]} initial={r.version} />
          </Panel>
          <Panel title="Distributions">
            <ul className="space-y-1 text-sm">
              {data.distributions.map((d) => (
                <li key={d.id} className="flex items-center gap-2">
                  <Chip value={d.status} />
                  <Link to="/distributions/$id" params={{ id: d.id }} className="font-mono text-xs text-accent-700 hover:underline">
                    {d.id}
                  </Link>
                  <span className="text-xs text-slate-500">{d.strategy}</span>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>
    </main>
  )
}
