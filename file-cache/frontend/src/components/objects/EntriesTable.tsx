import { PinIcon, TrashIcon } from '@/components/icons'
import { Chip, StateChip } from '@/components/shared/Chips'
import { ago, bytes, shortEtag } from '@/lib/format'
import type { CacheEntry } from '@/types'

interface Props {
  entries: CacheEntry[]
  admin: boolean
  busy: string | null
  onAction: (e: CacheEntry, action: 'pin' | 'unpin' | 'evict') => void
}

export function EntriesTable({ entries, admin, busy, onAction }: Props) {
  return (
    <div className="card overflow-x-auto">
      <table className="w-full" aria-label="Cache entries">
        <thead className="bg-slate-50">
          <tr>
            {['File', 'Version', 'Node', 'State', 'Size', 'Refs', 'Pinned', 'Segment / freq', 'Hits', 'Last access', 'Validated', ...(admin ? [''] : [])].map((h, i) => (
              <th key={i} className="th">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {entries.length === 0 && (
            <tr>
              <td className="td text-slate-500" colSpan={12}>Nothing cached that you can read.</td>
            </tr>
          )}
          {entries.map((e) => (
            <tr key={`${e.node}/${e.id}`} className={e.state === 'evicting' ? 'bg-amber-50/50' : undefined}>
              <td className="td max-w-[280px]">
                <div className="truncate font-mono text-xs" title={e.key}>{e.ns}/{e.path}</div>
                {e.superseded && <Chip tone="slate">superseded</Chip>}
              </td>
              <td className="td font-mono text-xs" title={e.etag}>{shortEtag(e.etag)}</td>
              <td className="td whitespace-nowrap font-mono text-xs">{e.node}</td>
              <td className="td">
                <StateChip state={e.state} />
                {e.fill && <div className="mt-0.5 text-[11px] text-slate-500">{bytes(e.fill.verifiedBytes)} verified · {e.fill.readers} readers</div>}
                {e.evictReason && <div className="mt-0.5 text-[11px] text-amber-700">{e.evictReason}</div>}
              </td>
              <td className="td tabular-nums">{bytes(e.size)}</td>
              <td className="td tabular-nums">{e.refCount > 0 ? <Chip tone="cyan">{e.refCount}</Chip> : 0}</td>
              <td className="td">{e.pinned ? <Chip tone="violet"><PinIcon className="h-3 w-3" /> pinned</Chip> : '—'}</td>
              <td className="td text-xs text-slate-500">{e.segment ?? '—'} · {e.frequency}</td>
              <td className="td tabular-nums">{e.hits}</td>
              <td className="td text-xs text-slate-500">{ago(e.lastAccess)}</td>
              <td className="td text-xs text-slate-500">{ago(e.validatedAt)}</td>
              {admin && (
                <td className="td whitespace-nowrap">
                  {e.state === 'complete' && e.admitted && (
                    <div className="flex gap-1">
                      <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={busy === e.id} onClick={() => onAction(e, e.pinned ? 'unpin' : 'pin')}>
                        <PinIcon className="h-3.5 w-3.5" /> {e.pinned ? 'Unpin' : 'Pin'}
                      </button>
                      <button type="button" className="btn-ghost !px-2 !py-1 text-xs" disabled={busy === e.id} onClick={() => onAction(e, 'evict')}>
                        <TrashIcon className="h-3.5 w-3.5" /> Evict
                      </button>
                    </div>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
