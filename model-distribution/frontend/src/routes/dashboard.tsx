import { Link, createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { LivePanels } from '@/components/live/LivePanels'
import { WaveTimeline } from '@/components/rollout/WaveTimeline'
import { Chip } from '@/components/shared/Chips'
import { EventList } from '@/components/shared/EventList'
import { Panel } from '@/components/shared/Panel'
import { StatTile } from '@/components/shared/StatTile'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/dashboard')({ component: Dashboard })

function Dashboard() {
  const { data: overview } = usePolling(api.overview, 2000)
  const latest = overview?.latestDistributionId
  const liveFetcher = useCallback(() => (latest ? api.live(latest) : Promise.resolve(null)), [latest])
  const { data: live } = usePolling(liveFetcher, 1000)
  const { data: events } = usePolling(useCallback(() => api.events({ limit: 14 }), []), 2000)
  const active = overview?.fleet.activeVersions ?? []
  return (
    <main className="page" data-testid="dashboard">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <StatTile label="Fleet" value={`${overview?.fleet.live ?? 0}/${overview?.fleet.hosts ?? 0} live`} tone={overview && overview.fleet.live < overview.fleet.hosts ? 'amber' : 'teal'} />
        <StatTile label="Serving" value={active[0]?.version ?? 'nothing yet'} hint={active.map((a) => `${a.version} on ${a.hosts}`).join(' · ') || 'no version active'} />
        <StatTile label="Releases" value={overview?.counts.releases ?? 0} hint={`${overview?.counts.distributions ?? 0} distributions`} />
        <StatTile label="Experiments done" value={overview?.counts.experiments ?? 0} />
        <StatTile label="Corrupt chunks caught" value={overview?.counts.corruptCaught ?? 0} tone={overview?.counts.corruptCaught ? 'rose' : 'slate'} hint="rejected on arrival, fetched elsewhere" />
      </div>
      {overview?.latestRollout && (
        <Panel
          title={
            <span>
              Latest rollout · <span className="font-mono normal-case">{overview.latestRollout.version}</span>
            </span>
          }
          right={
            <Link to="/rollouts/$id" params={{ id: overview.latestRollout.id }} className="text-xs text-accent-700 hover:underline">
              open <Chip value={overview.latestRollout.status} />
            </Link>
          }
        >
          <WaveTimeline rollout={overview.latestRollout} compact />
        </Panel>
      )}
      <div className="grid gap-4 xl:grid-cols-4">
        <div className="xl:col-span-3">
          {live ? (
            <Panel
              title="Latest distribution"
              right={
                <Link to="/distributions/$id" params={{ id: live.distribution.id }} className="text-xs text-accent-700 hover:underline">
                  details
                </Link>
              }
            >
              <LivePanels data={live} />
            </Panel>
          ) : (
            <Panel title="Latest distribution">
              <p className="text-sm text-slate-500">No distribution yet. Create a release and distribute it.</p>
            </Panel>
          )}
        </div>
        <Panel title="Recent events">
          <EventList events={events?.events ?? []} />
        </Panel>
      </div>
    </main>
  )
}
