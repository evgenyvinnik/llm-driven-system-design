import { useState } from 'react'
import { TrashIcon } from '@/components/icons'
import { Chip } from '@/components/shared/Chips'
import type { Namespace } from '@/types'

interface Props {
  ns: Namespace
  admin: boolean
  onPolicy: (maxAgeSeconds: number, staleIfErrorSeconds: number) => void
  onGrant: (principalType: 'user' | 'tenant', principal: string) => void
  onRevoke: (id: number) => void
}

export function NamespaceCard({ ns, admin, onPolicy, onGrant, onRevoke }: Props) {
  const [maxAge, setMaxAge] = useState(ns.maxAgeSeconds)
  const [stale, setStale] = useState(ns.staleIfErrorSeconds)
  const [ptype, setPtype] = useState<'user' | 'tenant'>('tenant')
  const [principal, setPrincipal] = useState('')
  return (
    <div className="card p-4">
      <div className="flex items-baseline justify-between gap-2">
        <div>
          <span className="font-mono text-sm font-semibold">{ns.name}</span> <span className="text-sm text-slate-600">{ns.displayName}</span>
        </div>
        {ns.staleIfErrorSeconds > 0 ? <Chip tone="amber">stale-if-error {ns.staleIfErrorSeconds}s</Chip> : <Chip tone="slate">never stale</Chip>}
      </div>
      <p className="mt-1 text-xs text-slate-500">{ns.description}</p>
      <div className="mt-3 text-xs font-mono text-slate-600">X-Cache-Policy: max-age={ns.maxAgeSeconds}, stale-if-error={ns.staleIfErrorSeconds}</div>
      {admin && (
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            onPolicy(maxAge, stale)
          }}
        >
          <label className="text-xs text-slate-600">
            max-age (s)
            <input className="input mt-0.5 block w-24" type="number" min={0} value={maxAge} onChange={(e) => setMaxAge(Number(e.target.value))} />
          </label>
          <label className="text-xs text-slate-600">
            stale-if-error (s, 0 = never)
            <input className="input mt-0.5 block w-24" type="number" min={0} value={stale} onChange={(e) => setStale(Number(e.target.value))} />
          </label>
          <button type="submit" className="btn-ghost">Save policy</button>
        </form>
      )}
      {admin && (
        <div className="mt-4">
          <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Read grants</div>
          <ul className="mt-1 divide-y divide-slate-100">
            {ns.grants.map((g) => (
              <li key={g.id} className="flex items-center justify-between py-1.5 text-sm">
                <span>
                  <Chip tone={g.principalType === 'tenant' ? 'blue' : 'violet'}>{g.principalType}</Chip> <span className="font-mono">{g.principal}</span>
                  <span className="ml-2 text-xs text-slate-400">by {g.grantedBy ?? '—'}</span>
                </span>
                <button type="button" className="btn-ghost !px-2 !py-1 text-xs" onClick={() => onRevoke(g.id)}>
                  <TrashIcon className="h-3.5 w-3.5" /> Revoke
                </button>
              </li>
            ))}
          </ul>
          <form
            className="mt-2 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (principal.trim()) onGrant(ptype, principal.trim())
              setPrincipal('')
            }}
          >
            <select className="input" value={ptype} onChange={(e) => setPtype(e.target.value as 'user' | 'tenant')} aria-label="Principal type">
              <option value="tenant">tenant</option>
              <option value="user">user id</option>
            </select>
            <input className="input flex-1 font-mono" placeholder="tenant-b or u_bob" value={principal} onChange={(e) => setPrincipal(e.target.value)} aria-label="Principal" />
            <button type="submit" className="btn-primary">Grant</button>
          </form>
        </div>
      )}
    </div>
  )
}
