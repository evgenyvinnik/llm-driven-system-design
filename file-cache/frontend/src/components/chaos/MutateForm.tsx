import { useState } from 'react'

export function MutateForm({ onMutate }: { onMutate: (ns: string, path: string) => Promise<string> }) {
  const [target, setTarget] = useState('shared/catalog.json')
  const [note, setNote] = useState<string | null>(null)
  return (
    <form
      className="card flex flex-wrap items-end gap-3 p-4"
      aria-label="Publish a new version"
      onSubmit={async (e) => {
        e.preventDefault()
        const [ns, ...rest] = target.split('/')
        setNote(await onMutate(ns, rest.join('/')))
      }}
    >
      <div className="w-full">
        <div className="card-title">Publish a new version at the origin</div>
        <p className="text-xs text-slate-500">The ETag changes. Caches revalidate after max-age; readers of the old version finish on the old bytes.</p>
      </div>
      <input className="input w-80 font-mono" value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Object to change" />
      <button type="submit" className="btn-primary">New version</button>
      {note && <span className="text-xs text-slate-600">{note}</span>}
    </form>
  )
}
