import { createFileRoute } from '@tanstack/react-router'
import { CapInput } from '@/components/hosts/CapInput'
import { ServingSpark } from '@/components/hosts/ServingSpark'
import { Chip } from '@/components/shared/Chips'
import { Panel, ViewerNote } from '@/components/shared/Panel'
import { MiB, pct, rate } from '@/lib/format'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'

export const Route = createFileRoute('/hosts')({ component: Hosts })

function Hosts() {
  const canAct = useCanAct()
  const { data, refresh } = usePolling(api.hosts, 1000)
  const nic = (data?.network.hostNicMiBps ?? 8) * MiB
  return (
    <main className="page" data-testid="hosts">
      <Panel title="Network and distribution caps">
        <p className="mb-3 text-sm text-slate-600">
          Each host has an {data?.network.hostNicMiBps ?? 8} MiB/s NIC shared with its serving traffic. The distribution cap limits how much of it a release may take; raise it toward the NIC and serving traffic starts dropping (error rate) and queueing (latency).
        </p>
        <div className="flex flex-wrap items-center gap-6 text-sm">
          <span>
            Fleet cap: <CapInput label="Fleet cap" value={data?.network.defaultCapMiBps ?? 4} disabled={!canAct} onSet={(v) => api.setFleetCap(v).then(refresh)} /> MiB/s
          </span>
          <span>
            Rack link: <CapInput label="Rack link" value={data?.network.rackLinkMiBps ?? 6} disabled={!canAct} onSet={(v) => api.setNetwork({ rackLinkMiBps: v }).then(refresh)} /> MiB/s
          </span>
          <span>
            Origin: <CapInput label="Origin rate" value={data?.network.originMiBps ?? 4} disabled={!canAct} onSet={(v) => api.setNetwork({ originMiBps: v }).then(refresh)} /> MiB/s
            {data && data.network.originOutage !== 'ok' && <span className="ml-2 chip bg-rose-100 text-rose-800">origin {data.network.originOutage}</span>}
          </span>
          {data?.processes.map((p) => (
            <span key={p.name} className="text-xs text-slate-500">
              {p.name}: pid {p.pid ?? '—'} · {p.rssKb ? `${Math.round(p.rssKb / 1024)} MB` : '—'} · {p.status}
            </span>
          ))}
        </div>
        {!canAct && <ViewerNote />}
      </Panel>
      <Panel title="Hosts" right={data?.stale ? <span className="chip bg-amber-100 text-amber-800">tracker view stale</span> : null}>
        <div className="overflow-x-auto">
          <table className="w-full" aria-label="Hosts">
            <thead className="border-b border-slate-200">
              <tr>
                <th className="th">Host</th>
                <th className="th">Process</th>
                <th className="th">Serving</th>
                <th className="th">Versions on disk</th>
                <th className="th">Dist. cap</th>
                <th className="th">Down / up</th>
                <th className="th">NIC: demand · served · dist.</th>
                <th className="th">Served</th>
                <th className="th">Latency</th>
                <th className="th">Errors</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data?.hosts ?? []).map((h) => {
                const last = h.serving[h.serving.length - 1]
                return (
                  <tr key={h.id}>
                    <td className="td font-mono">
                      {h.id} <span className="text-xs text-slate-400">{h.rack}</span> {!h.live && <Chip value="lost" />}
                    </td>
                    <td className="td text-xs">
                      {h.process ? `${h.process.status} · ${h.process.rssKb ? Math.round(h.process.rssKb / 1024) + ' MB' : '—'}` : '—'}
                    </td>
                    <td className="td font-mono text-xs">
                      {h.current ?? '—'}
                      {h.previous && <span className="text-slate-400"> (prev {h.previous})</span>}
                    </td>
                    <td className="td">
                      <div className="flex flex-wrap gap-1">
                        {h.versions.map((v) => (
                          <span key={v.version} className="inline-flex items-center gap-1 text-xs">
                            <span className="font-mono">{v.version}</span>
                            <Chip value={v.state} />
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="td whitespace-nowrap text-xs">
                      <CapInput label={`Cap for ${h.id}`} value={h.capMiBps} disabled={!canAct || !h.live} onSet={(v) => api.setCap(h.id, v).then(refresh)} />
                      {h.slowed && <span className="ml-1 text-amber-700">straggler</span>}
                    </td>
                    <td className="td num text-xs">
                      {rate(h.rates.downBps)} / {rate(h.rates.upBps)}
                    </td>
                    <td className="td">
                      <ServingSpark samples={h.serving} nicBps={nic} />
                    </td>
                    <td className="td num text-xs">{last ? pct(last.satisfaction) : '—'}</td>
                    <td className="td num text-xs">{last ? `${Math.round(last.latencyMs)} ms` : '—'}</td>
                    <td className={`td num text-xs ${(h.health.errorRate ?? 0) > 0.05 ? 'text-rose-800' : ''}`}>{pct(h.health.errorRate ?? 0)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </Panel>
    </main>
  )
}
