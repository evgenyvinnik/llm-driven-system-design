import { createFileRoute } from '@tanstack/react-router'
import { FillsTable } from '@/components/dashboard/FillsTable'
import { NodesTable } from '@/components/dashboard/NodesTable'
import { EvictionsCard, RingCard } from '@/components/dashboard/SideCards'
import { TotalsTiles } from '@/components/dashboard/TotalsTiles'
import { RefreshIcon } from '@/components/icons'
import { ErrorNote, Loading, PageHeader } from '@/components/shared/Notes'
import { time } from '@/lib/format'
import { usePoll } from '@/lib/use-poll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/')({ component: DashboardPage })

function DashboardPage() {
  const { data, error, reload } = usePoll(api.dashboard, 2000)
  const admin = useAuthStore((s) => s.user?.role === 'admin')
  if (!data) return error ? <div className="page"><ErrorNote>{error}</ErrorNote></div> : <Loading />
  return (
    <div className="page">
      <PageHeader title="Dashboard">
        <div className="flex items-center gap-2 text-xs text-slate-500">
          updated {time(data.generatedAt)}
          {admin && (
            <button type="button" className="btn-ghost" onClick={() => void api.resetStats().then(reload)}>
              <RefreshIcon className="h-3.5 w-3.5" /> Reset counters
            </button>
          )}
        </div>
      </PageHeader>
      {error && <ErrorNote>{error}</ErrorNote>}
      <TotalsTiles t={data.totals} />
      <div className="grid gap-4 lg:grid-cols-2">
        <EvictionsCard t={data.totals} />
        <RingCard ring={data.ring} origin={data.origin} />
      </div>
      <FillsTable inFlight={data.totals.inFlight} recent={data.totals.recentFills} />
      <NodesTable nodes={data.nodes} />
    </div>
  )
}
