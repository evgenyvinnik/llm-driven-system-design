import { createFileRoute } from '@tanstack/react-router'
import { ActiveGamesTable, FailoverTable, InstancesTable, QueuesTable } from '@/components/admin/AdminTables'
import { ErrorNote, Loading } from '@/components/shared/Feedback'
import { usePoll } from '@/hooks/usePoll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/admin')({ component: AdminPage })

function AdminPage() {
  const isAdmin = useAuthStore((s) => s.user?.isAdmin)
  const { data, error, refresh } = usePoll(() => api.adminOverview(), 2000)
  if (!isAdmin) return <main className="p-4"><ErrorNote message="Admins only" /></main>
  if (!data) return error ? <main className="p-4"><ErrorNote message={error} /></main> : <Loading />
  const crash = async (id: string) => {
    if (!window.confirm(`Crash ${id}? Its games move to another instance after the lease expires.`)) return
    await api.adminCrash(id).catch(() => undefined)
    void refresh()
  }
  return (
    <main className="mx-auto max-w-7xl space-y-5 p-4">
      <div>
        <h1 className="text-2xl font-semibold">Operations</h1>
        <p className="text-sm text-ink-600">
          Lease {data.config.leaseMs / 1000} s, renewed every {data.config.renewMs / 1000} s · lag credit cap {data.config.lagCapMs} ms · abort window {data.config.abortMs / 1000} s · acquisitions {data.writerEventTotals.acquire ?? 0}, takeovers{' '}
          {data.writerEventTotals.takeover ?? 0}
        </p>
      </div>
      {error && <ErrorNote message={error} />}
      <div className="grid gap-5 lg:grid-cols-[3fr_2fr]">
        <div className="card overflow-x-auto">
          <h2 className="card-title">Writers (game services)</h2>
          <InstancesTable data={data} onCrash={(id) => void crash(id)} />
        </div>
        <div className="card space-y-3">
          <h2 className="card-title">Gateways</h2>
          <ul className="space-y-1 text-sm">
            {data.gateways.map((g) => (
              <li key={g.name} className="flex justify-between">
                <span className="font-mono">{g.name}</span>
                <span>{g.live ? `${g.sockets} sockets` : 'down'}</span>
              </li>
            ))}
          </ul>
          <h2 className="card-title pt-2">Matchmaking</h2>
          <QueuesTable data={data} />
        </div>
      </div>
      <div className="card overflow-x-auto">
        <h2 className="card-title">Failovers (writer takeovers)</h2>
        <FailoverTable data={data} />
      </div>
      <div className="card overflow-x-auto">
        <h2 className="card-title">Active games and their writers</h2>
        <ActiveGamesTable data={data} />
      </div>
    </main>
  )
}
