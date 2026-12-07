import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { RolloutControls } from '@/components/rollout/RolloutControls'
import { RolloutHostTable } from '@/components/rollout/RolloutHostTable'
import { WaveTimeline } from '@/components/rollout/WaveTimeline'
import { Chip } from '@/components/shared/Chips'
import { EventList } from '@/components/shared/EventList'
import { Loading } from '@/components/shared/Loading'
import { Panel } from '@/components/shared/Panel'
import { StatTile } from '@/components/shared/StatTile'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/rollouts/$id')({ component: RolloutPage })

function RolloutPage() {
  const { id } = Route.useParams()
  const { data, refresh } = usePolling(useCallback(() => api.rollout(id), [id]), 1000)
  const { data: events } = usePolling(useCallback(() => api.events({ rolloutId: data?.rollout.id ?? id, limit: 40 }), [data?.rollout.id, id]), 1500)
  if (!data) return <Loading />
  const r = data.rollout
  const counts = (s: string) => r.hosts.filter((h) => h.status === s).length
  return (
    <main className="page" data-testid="rollout">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-semibold">
          Rollout of <span className="font-mono">{r.version}</span>
        </h1>
        <Chip value={r.status} />
        {r.blocked && <span className="chip bg-amber-100 text-amber-800">{r.blocked}</span>}
      </div>
      {r.haltedReason && (
        <div className="card border-rose-200 bg-rose-50/60 p-3 text-sm text-rose-900" data-halted="true">
          <strong>Halted:</strong> {r.haltedReason}. {r.policy.autoRollback ? 'Every host that switched was sent back to its previous version, which was still staged on its disk.' : 'Waiting for a person.'}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatTile label="Wave" value={`${r.currentWave} of ${r.waves.length - 1}`} />
        <StatTile label="Healthy on new version" value={counts('healthy')} tone="teal" />
        <StatTile label="Failed health" value={counts('failed')} tone={counts('failed') ? 'rose' : 'slate'} />
        <StatTile label="Rolled back" value={counts('rolled_back')} tone={counts('rolled_back') ? 'amber' : 'slate'} />
        <StatTile label="Unavailable at once" value={`${r.maxUnavailableObserved} / ${r.policy.maxUnavailable}`} hint="most seen / allowed" />
      </div>
      <Panel title="Waves">
        <WaveTimeline rollout={r} />
      </Panel>
      <Panel title="Controls">
        <RolloutControls rollout={r} onChange={() => void refresh()} />
      </Panel>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Hosts" className="xl:col-span-2">
          <RolloutHostTable rollout={r} />
        </Panel>
        <Panel title="Timeline">
          <EventList events={events?.events ?? []} />
        </Panel>
      </div>
    </main>
  )
}
