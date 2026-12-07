import { useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { ViewerNote } from '@/components/shared/Panel'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'

export function CreateReleaseForm() {
  const canAct = useCanAct()
  const navigate = useNavigate()
  const [version, setVersion] = useState('')
  const [sizeMiB, setSize] = useState(64)
  const [chunkKiB, setChunk] = useState(512)
  const [unhealthy, setUnhealthy] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const { release } = await api.createRelease({ version, sizeMiB, chunkKiB, healthFaultRate: unhealthy ? 0.35 : null, notes: unhealthy ? 'deliberately unhealthy demo build' : undefined })
      void navigate({ to: '/releases/$version', params: { version: release.version } })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed')
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3" aria-label="Create release">
      <div>
        <label className="label" htmlFor="ver">Version</label>
        <input id="ver" className="input w-36" placeholder="v5" value={version} onChange={(e) => setVersion(e.target.value)} />
      </div>
      <div>
        <label className="label" htmlFor="size">Size (MiB)</label>
        <input id="size" type="number" min={1} max={256} className="input w-24" value={sizeMiB} onChange={(e) => setSize(Number(e.target.value))} />
      </div>
      <div>
        <label className="label" htmlFor="chunk">Chunk (KiB)</label>
        <select id="chunk" className="input w-28" value={chunkKiB} onChange={(e) => setChunk(Number(e.target.value))}>
          {[256, 512, 1024, 2048, 4096].map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </div>
      <label className="flex items-center gap-2 pb-2 text-sm text-slate-700">
        <input type="checkbox" checked={unhealthy} onChange={(e) => setUnhealthy(e.target.checked)} /> deliberately unhealthy (35% errors)
      </label>
      <button type="submit" className="btn-primary" disabled={!canAct || !version || busy}>
        {busy ? 'Building and signing…' : 'Create and sign'}
      </button>
      {!canAct && <ViewerNote />}
      {error && <p className="w-full text-sm text-rose-800">{error}</p>}
    </form>
  )
}
