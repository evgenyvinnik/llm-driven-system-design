import { createFileRoute } from '@tanstack/react-router'
import { MutateForm } from '@/components/chaos/MutateForm'
import { OriginRequests } from '@/components/chaos/OriginRequests'
import { OriginSettings } from '@/components/chaos/OriginSettings'
import { SwitchesPanel } from '@/components/chaos/SwitchesPanel'
import { ErrorNote, Loading, PageHeader } from '@/components/shared/Notes'
import { bytes, num } from '@/lib/format'
import { usePoll } from '@/lib/use-poll'
import { api } from '@/services/api'

export const Route = createFileRoute('/chaos')({ component: ChaosPage })

function ChaosPage() {
  const { data, error, reload } = usePoll(api.chaos, 2500)
  if (!data) return error ? <div className="page"><ErrorNote>{error}</ErrorNote></div> : <Loading />
  if (!data.reachable || !data.chaos || !data.stats) return <div className="page"><ErrorNote>Origin proxy unreachable: {data.error}</ErrorNote></div>
  const s = data.stats
  return (
    <div className="page">
      <PageHeader title="Origin chaos">
        <button type="button" className="btn-ghost" onClick={() => void api.setChaos({ disarmAll: true }).then(reload)}>
          Disarm all
        </button>
      </PageHeader>
      <p className="text-sm text-slate-600">
        The origin proxy sits between the cache nodes and MinIO. {num(s.requests)} requests since the last reset: {num(s.bodyFetches)} body fetches, {num(s.notModified)} answered 304, {bytes(s.bytesSent)} sent, faults injected {JSON.stringify(s.injected)}.
      </p>
      <SwitchesPanel switches={data.chaos.switches} onArm={(name, count, filter) => void api.setChaos({ arm: { name, count, pathFilter: filter || null } }).then(reload)} />
      <div className="grid gap-4 lg:grid-cols-2">
        <OriginSettings latencyMs={data.chaos.latencyMs} bandwidthBps={data.chaos.bandwidthBps} onSave={(latencyMs, bandwidthBps) => void api.setChaos({ latencyMs, bandwidthBps }).then(reload)} />
        <MutateForm
          onMutate={async (ns, path) => {
            try {
              const r = await api.mutate(ns, path)
              reload()
              return `${ns}/${path} is now version ${r.version} (etag ${r.etag.slice(0, 8)})`
            } catch (err) {
              return (err as Error).message
            }
          }}
        />
      </div>
      <OriginRequests recent={s.recent} />
    </div>
  )
}
