import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useMemo, useState } from 'react'
import { RunsChart } from '@/components/estimator/RunsChart'
import { Panel } from '@/components/shared/Panel'
import { seconds } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/estimator')({ component: Estimator })

const MiB = 1024 * 1024
const PRESETS = {
  production: { label: '500 GB, 1,000 hosts, 10 Gbit/s', fileGB: 500, hosts: 1000, originGbps: 10, hostGbps: 10, rackGbps: 0, chunkMiB: 64 },
  local: { label: 'Local fleet: 64 MiB, 16 hosts, 4 MiB/s', fileGB: (64 * MiB) / 1e9, hosts: 16, originGbps: (4 * MiB * 8) / 1e9, hostGbps: (4 * MiB * 8) / 1e9, rackGbps: (6 * MiB * 8) / 1e9, chunkMiB: 0.5 },
}

function Estimator() {
  const [p, setP] = useState(PRESETS.production)
  const q = useMemo(
    () => ({ fileBytes: p.fileGB * 1e9, hosts: p.hosts, originBps: (p.originGbps * 1e9) / 8, hostDownBps: (p.hostGbps * 1e9) / 8, hostUpBps: (p.hostGbps * 1e9) / 8, rackLinkBps: (p.rackGbps * 1e9) / 8, chunkBytes: p.chunkMiB * MiB }),
    [p],
  )
  const { data } = usePolling(useCallback(() => api.estimator(q), [q]), 0)
  const { data: runs } = usePolling(api.runs, 5000)
  const field = (key: keyof typeof p, label: string, step = 'any') => (
    <div>
      <label className="label" htmlFor={key}>{label}</label>
      <input id={key} type="number" step={step} className="input w-32" value={Number(p[key])} onChange={(e) => setP({ ...p, [key]: Number(e.target.value) })} />
    </div>
  )
  const b = data?.bounds
  const rows: [string, number | null | undefined, string][] = b
    ? [
        ['Every host from the origin', b.originOnlySeconds, 'N·F / Bo'],
        ['One copy through the origin', b.singleCopySeconds, 'F / Bo'],
        ['Each host receives the file', b.hostDownloadSeconds, 'F / Bd'],
        ['Total upload capacity', b.aggregateUploadSeconds, 'N·F / (Bo + N·Bu)'],
        ['One copy into each rack', b.rackLinkSeconds, 'F / C'],
        ['Peer-assisted lower bound', b.peerLowerBoundSeconds, `max of the four above (binds on ${b.binding})`],
        ['Bound + pipeline depth', b.peerEstimateSeconds, `${b.pipelineHops} hops × chunk / Bd`],
      ]
    : []
  return (
    <main className="page" data-testid="estimator">
      <Panel title="Bandwidth lower bounds">
        <div className="mb-3 flex flex-wrap gap-2">
          {Object.entries(PRESETS).map(([k, v]) => (
            <button key={k} type="button" className="btn-secondary" onClick={() => setP(v)}>
              {v.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-3">
          {field('fileGB', 'File (GB)')}
          {field('hosts', 'Hosts', '1')}
          {field('originGbps', 'Origin (Gbit/s)')}
          {field('hostGbps', 'Host cap (Gbit/s)')}
          {field('rackGbps', 'Rack link (Gbit/s, 0 = flat)')}
          {field('chunkMiB', 'Chunk (MiB)')}
        </div>
        <table className="mt-4 w-full max-w-3xl" aria-label="Bounds">
          <tbody className="divide-y divide-slate-100">
            {rows.map(([label, s, formula]) => (
              <tr key={label}>
                <td className="td">{label}</td>
                <td className="td text-right font-mono font-semibold">{s === null || s === undefined ? 'n/a' : seconds(s)}</td>
                <td className="td text-xs text-slate-500">{formula}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Panel>
      <Panel title="Measured local runs against their own bounds">
        <p className="mb-2 text-xs text-slate-500">Pale bar: the run&apos;s lower bound. Dark bar: measured time until every host was complete. Amber dot: the origin-only time for the same run. Log scale.</p>
        <RunsChart runs={runs?.runs ?? []} />
      </Panel>
    </main>
  )
}
