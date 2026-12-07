import { createFileRoute } from '@tanstack/react-router'
import { ReadsTable } from '@/components/reads/ReadsTable'
import { TryRead } from '@/components/reads/TryRead'
import { ErrorNote, PageHeader } from '@/components/shared/Notes'
import { usePoll } from '@/lib/use-poll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/reads')({ component: ReadsPage })

function ReadsPage() {
  const admin = useAuthStore((s) => s.user?.role === 'admin')
  const { data, error } = usePoll(() => api.reads(50), 2500)
  return (
    <div className="page">
      <PageHeader title="Reads" />
      <p className="text-sm text-slate-600">
        {admin ? 'Every request the nodes served or refused' : 'Your requests'}, newest first, from each node’s access log. Denials are decided at the cache node before it looks at its index.
      </p>
      <TryRead />
      {error && <ErrorNote>{error}</ErrorNote>}
      <ReadsTable records={data?.records ?? []} />
    </div>
  )
}
