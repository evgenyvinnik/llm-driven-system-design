import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { AclStatus, AuditList } from '@/components/namespaces/AclStatus'
import { NamespaceCard } from '@/components/namespaces/NamespaceCard'
import { ErrorNote, Loading, PageHeader } from '@/components/shared/Notes'
import { usePoll } from '@/lib/use-poll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/namespaces')({ component: NamespacesPage })

function NamespacesPage() {
  const admin = useAuthStore((s) => s.user?.role === 'admin')
  const { data, error, reload } = usePoll(api.namespaces, 2500)
  const audit = usePoll(() => (admin ? api.audit() : Promise.resolve({ audit: [] })), 4000, [admin])
  const [note, setNote] = useState<string | null>(null)
  const act = async (fn: () => Promise<{ aclVersion: number }>, what: string) => {
    try {
      const r = await fn()
      setNote(`${what}: ACL version is now v${r.aclVersion}; nodes enforce it within about a second.`)
    } catch (err) {
      setNote((err as Error).message)
    }
    reload()
    audit.reload()
  }
  if (!data) return error ? <div className="page"><ErrorNote>{error}</ErrorNote></div> : <Loading />
  return (
    <div className="page">
      <PageHeader title={admin ? 'Namespaces & ACLs' : 'Your namespaces'} />
      {note && <div className="rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">{note}</div>}
      {admin && <AclStatus data={data} />}
      <section aria-label="Namespaces" className="grid gap-4 lg:grid-cols-3">
        {data.namespaces.map((ns) => (
          <NamespaceCard
            key={ns.name}
            ns={ns}
            admin={admin}
            onPolicy={(maxAgeSeconds, staleIfErrorSeconds) => void act(() => api.updatePolicy(ns.name, { maxAgeSeconds, staleIfErrorSeconds }), `${ns.name} policy saved`)}
            onGrant={(t, p) => void act(() => api.addGrant(ns.name, t, p), `granted ${t} ${p} on ${ns.name}`)}
            onRevoke={(id) => void act(() => api.revokeGrant(ns.name, id), `revoked a grant on ${ns.name}`)}
          />
        ))}
      </section>
      {!admin && <p className="text-sm text-slate-600">Each namespace’s policy is sent with every response in the X-Cache-Policy header. Grants are managed by an admin.</p>}
      {admin && <AuditList items={audit.data?.audit ?? []} />}
    </div>
  )
}
