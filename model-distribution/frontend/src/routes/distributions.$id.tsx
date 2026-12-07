import { createFileRoute } from '@tanstack/react-router'
import { useCallback } from 'react'
import { LivePanels } from '@/components/live/LivePanels'
import { EventList } from '@/components/shared/EventList'
import { Loading } from '@/components/shared/Loading'
import { Panel } from '@/components/shared/Panel'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'

export const Route = createFileRoute('/distributions/$id')({ component: DistributionPage })

function DistributionPage() {
  const { id } = Route.useParams()
  const { data } = usePolling(useCallback(() => api.live(id), [id]), 1000)
  const realId = data?.distribution.id
  const { data: events } = usePolling(useCallback(() => (realId ? api.events({ distributionId: realId, limit: 60 }) : Promise.resolve({ events: [] })), [realId]), 2000)
  if (!data) return <Loading />
  return (
    <main className="page" data-testid="distribution">
      <h1 className="text-lg font-semibold">
        Distribution <span className="font-mono">{data.distribution.id}</span>
      </h1>
      {data.distribution.summary?.reason && <p className="text-sm text-rose-800">{data.distribution.summary.reason}</p>}
      <LivePanels data={data} />
      <Panel title="What happened">
        <EventList events={events?.events ?? []} />
      </Panel>
    </main>
  )
}
