import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { EntriesTable } from '@/components/objects/EntriesTable'
import { ErrorNote, PageHeader } from '@/components/shared/Notes'
import { bytes } from '@/lib/format'
import { usePoll } from '@/lib/use-poll'
import { api } from '@/services/api'
import { useAuthStore } from '@/stores/auth-store'
import type { CacheEntry } from '@/types'

export const Route = createFileRoute('/objects')({ component: ObjectsPage })

const STATES = ['', 'complete', 'filling', 'evicting', 'transient']

function ObjectsPage() {
  const user = useAuthStore((s) => s.user)
  const [ns, setNs] = useState('')
  const [state, setState] = useState('')
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const { data, error, reload } = usePoll(() => api.entries({ ns, state, q }), 2500, [ns, state, q])
  const act = async (e: CacheEntry, action: 'pin' | 'unpin' | 'evict') => {
    setBusy(e.id)
    try {
      await api.entryAction(e.node, e.id, action)
      setNote(action === 'evict' && e.refCount > 0 ? `Evicted ${e.path}: ${e.refCount} reader(s) keep it readable; its space is freed when they finish.` : `${action} ${e.path}: done`)
    } catch (err) {
      setNote((err as Error).message)
    }
    setBusy(null)
    reload()
  }
  const entries = (data?.entries ?? []).slice(0, 80)
  const total = (data?.entries ?? []).reduce((a, e) => a + e.size, 0)
  return (
    <div className="page">
      <PageHeader title="Objects">
        <div className="flex flex-wrap items-center gap-2">
          <select className="input" value={ns} onChange={(e) => setNs(e.target.value)} aria-label="Namespace">
            <option value="">all namespaces</option>
            {user?.namespaces.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <select className="input" value={state} onChange={(e) => setState(e.target.value)} aria-label="State">
            {STATES.map((s) => <option key={s} value={s}>{s || 'any state'}</option>)}
          </select>
          <input className="input w-56" placeholder="path contains…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search" />
        </div>
      </PageHeader>
      <p className="text-sm text-slate-600">
        Every cached version on every node, in namespaces you can read: {data ? `${data.total} entries (${bytes(total)}); fills, in-use evictions, pins and old versions first, then most recently used, showing ${entries.length}` : '…'}. A key is <span className="font-mono">namespace/path@etag</span>, so versions coexist.
      </p>
      {error && <ErrorNote>{error}</ErrorNote>}
      {note && <div className="rounded-md border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">{note}</div>}
      <EntriesTable entries={entries} admin={user?.role === 'admin'} busy={busy} onAction={(e, a) => void act(e, a)} />
    </div>
  )
}
