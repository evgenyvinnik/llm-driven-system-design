import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useState } from 'react'
import { EventList } from '@/components/shared/EventList'
import { Panel, ViewerNote } from '@/components/shared/Panel'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'

export const Route = createFileRoute('/chaos')({ component: Chaos })

const CHAOS_KINDS = 'chaos_host_kill,chaos_host_start,chaos_host_restart,chaos_corrupt_disk,chaos_corrupt_transit,chaos_slowed,chaos_unslowed,chaos_tracker_restart,chaos_origin,tracker_view_rebuilt,host_lost,host_returned,download_resumed,corrupt_chunk_rejected,peer_penalized,peer_banned,corrupt_on_disk'

function Chaos() {
  const canAct = useCanAct()
  const { data, refresh } = usePolling(api.hosts, 1500)
  const { data: events } = usePolling(useCallback(() => api.events({ kinds: CHAOS_KINDS, limit: 30 }), []), 2000)
  const [msg, setMsg] = useState<string | null>(null)
  const act = (label: string, fn: () => Promise<unknown>) => async () => {
    setMsg(null)
    try {
      const r = await fn()
      setMsg(`${label}: ${JSON.stringify(r)}`)
      void refresh()
    } catch (err) {
      setMsg(`${label} failed: ${err instanceof Error ? err.message : 'error'}`)
    }
  }
  const btn = 'btn-secondary px-2 py-0.5 text-xs'
  return (
    <main className="page" data-testid="chaos">
      <Panel title="Fleet faults">
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-danger" disabled={!canAct} onClick={act('tracker restart', api.restartTracker)}>
            Restart the tracker (memory lost)
          </button>
          <button type="button" className="btn-danger" disabled={!canAct} onClick={act('origin partial', () => api.origin('partial'))}>
            Origin: partial outage (50% fail)
          </button>
          <button type="button" className="btn-danger" disabled={!canAct} onClick={act('origin down', () => api.origin('down'))}>
            Origin: down
          </button>
          <button type="button" className="btn-secondary" disabled={!canAct} onClick={act('origin ok', () => api.origin('ok'))}>
            Origin: recover
          </button>
          <span className="self-center text-xs text-slate-500">origin is {data?.network.originOutage ?? '…'}</span>
        </div>
        {!canAct && <ViewerNote />}
        {msg && <p className="mt-2 break-all font-mono text-xs text-slate-600">{msg}</p>}
      </Panel>
      <div className="grid gap-4 xl:grid-cols-5">
        <Panel title="Host faults" className="xl:col-span-3">
          <table className="w-full" aria-label="Host chaos">
            <thead className="border-b border-slate-200">
              <tr>
                <th className="th">Host</th>
                <th className="th">Process</th>
                <th className="th">Kill / start</th>
                <th className="th">Corrupt a chunk</th>
                <th className="th">Straggler</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {(data?.hosts ?? []).map((h) => (
                <tr key={h.id}>
                  <td className="td font-mono">
                    {h.id} <span className="text-xs text-slate-400">{h.rack}</span>
                  </td>
                  <td className="td text-xs">{h.process?.status ?? '—'}{h.corruptTransitPending > 0 && <span className="ml-1 text-rose-800">{h.corruptTransitPending} armed</span>}</td>
                  <td className="td space-x-1 whitespace-nowrap">
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`kill ${h.id}`, () => api.chaosHost(h.id, 'kill'))}>kill</button>
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`start ${h.id}`, () => api.chaosHost(h.id, 'start'))}>start</button>
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`restart ${h.id}`, () => api.chaosHost(h.id, 'restart'))}>restart</button>
                  </td>
                  <td className="td space-x-1 whitespace-nowrap">
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`corrupt disk ${h.id}`, () => api.corrupt(h.id, 'disk'))}>on disk</button>
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`corrupt transit ${h.id}`, () => api.corrupt(h.id, 'transit'))}>in transit</button>
                  </td>
                  <td className="td space-x-1 whitespace-nowrap">
                    <button type="button" className={btn} disabled={!canAct} onClick={act(`slow ${h.id}`, () => api.slow(h.id))}>slow</button>
                    <button type="button" className={btn} disabled={!canAct || !h.slowed} onClick={act(`restore ${h.id}`, () => api.slow(h.id, true))}>restore</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Panel>
        <Panel title="Faults and recoveries" className="xl:col-span-2">
          <EventList events={events?.events ?? []} empty="No faults injected yet" />
        </Panel>
      </div>
    </main>
  )
}
