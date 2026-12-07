import { useState } from 'react'
import { PlayIcon } from '@/components/icons'
import { CacheChip } from '@/components/shared/Chips'
import { bytes, shortEtag, time } from '@/lib/format'
import { api } from '@/services/api'
import { useReadsStore } from '@/stores/reads-store'

const EXAMPLES = ['tenant-a/configs/file-0001.bin', 'tenant-a/models/tokenizer-v3.bin', 'tenant-b/configs/file-0001.bin', 'shared/catalog.json']

/** Reads a file through the router from this browser and shows what the cache answered. */
export function TryRead() {
  const [path, setPath] = useState(EXAMPLES[0])
  const [range, setRange] = useState('')
  const [busy, setBusy] = useState(false)
  const outcomes = useReadsStore((s) => s.outcomes)
  const add = useReadsStore((s) => s.add)
  const run = async () => {
    setBusy(true)
    add(await api.readFile(path.replace(/^\/+/, ''), range ? `bytes=${range}` : undefined))
    setBusy(false)
  }
  return (
    <div className="card p-4">
      <div className="card-title">Try a read</div>
      <form
        className="mt-2 flex flex-wrap items-center gap-2"
        aria-label="Try a read"
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <input className="input w-96 font-mono" value={path} onChange={(e) => setPath(e.target.value)} list="example-paths" aria-label="Path" />
        <datalist id="example-paths">{EXAMPLES.map((p) => <option key={p} value={p} />)}</datalist>
        <input className="input w-36 font-mono" placeholder="range e.g. 0-1023" value={range} onChange={(e) => setRange(e.target.value)} aria-label="Byte range" />
        <button type="submit" className="btn-primary" disabled={busy}>
          <PlayIcon className="h-3.5 w-3.5" /> {busy ? 'Reading…' : 'Read'}
        </button>
      </form>
      {outcomes.length > 0 && (
        <ul className="mt-3 divide-y divide-slate-100 text-sm">
          {outcomes.map((o) => (
            <li key={o.at} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5">
              <span className="text-xs text-slate-400">{time(o.at)}</span>
              <span className="font-mono text-xs">{o.path}</span>
              <span className="tabular-nums">{o.status || 'network error'}</span>
              <CacheChip status={o.cache} />
              {o.stale && <span className="text-xs text-amber-700">stale by {o.stale}s</span>}
              <span className="text-xs text-slate-500">{o.route ?? o.node ?? ''}</span>
              <span className="text-xs tabular-nums text-slate-500">{bytes(o.bytes)} in {o.ms} ms</span>
              {o.etag && <span className="font-mono text-xs text-slate-400">etag {shortEtag(o.etag)}</span>}
              {o.error && <span className="text-xs text-rose-700">{o.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
