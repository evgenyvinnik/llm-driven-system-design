import { Chip } from '@/components/shared/Chips'
import { ago } from '@/lib/format'
import type { AuditItem, NamespacesResponse } from '@/types'

/** Which ACL version each node enforces: a revocation is in force once every live node shows the new version. */
export function AclStatus({ data }: { data: NamespacesResponse }) {
  return (
    <div className="card p-4">
      <div className="card-title">ACL propagation</div>
      <p className="mt-1 text-xs text-slate-500">
        Source of truth: PostgreSQL, version <span className="font-mono">v{data.version}</span>. Nodes reload on a Valkey message and also poll every second, so a revocation applies to new requests within about a second, and streams already open are cut.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {data.nodeAclVersions.map((n) => (
          <Chip key={n.node} tone={!n.alive ? 'slate' : n.version === data.version ? 'green' : 'amber'}>
            {n.node}: {n.version === null ? 'unreachable' : `v${n.version}`} {n.loadedAt ? `· loaded ${ago(n.loadedAt)}` : ''}
          </Chip>
        ))}
      </div>
    </div>
  )
}

export function AuditList({ items }: { items: AuditItem[] }) {
  return (
    <div className="card p-4">
      <div className="card-title">Audit log</div>
      <ul className="mt-2 divide-y divide-slate-100 text-sm" aria-label="Audit log">
        {items.length === 0 && <li className="py-1.5 text-slate-500">No admin actions yet.</li>}
        {items.slice(0, 15).map((a) => (
          <li key={a.id} className="flex flex-wrap gap-x-2 py-1.5">
            <span className="text-xs text-slate-400">{ago(Date.parse(a.createdAt))}</span>
            <span className="font-medium">{a.actor}</span>
            <span className="font-mono text-xs">{a.action}</span>
            <span className="font-mono text-xs text-slate-600">{a.target}</span>
            <span className="truncate text-xs text-slate-500">{JSON.stringify(a.detail).slice(0, 90)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
