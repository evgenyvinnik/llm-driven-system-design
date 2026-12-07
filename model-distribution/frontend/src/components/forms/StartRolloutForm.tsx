import { useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { ViewerNote } from '@/components/shared/Panel'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'
import type { Release } from '@/types'

export function StartRolloutForm({ releases, initial }: { releases: Release[]; initial?: string }) {
  const canAct = useCanAct()
  const navigate = useNavigate()
  const [version, setVersion] = useState(initial ?? releases[0]?.version ?? '')
  const [maxUnavailable, setMax] = useState(2)
  const [bake, setBake] = useState(3)
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    try {
      const { rollout } = await api.startRollout({ version, maxUnavailable, bakeSeconds: bake })
      void navigate({ to: '/rollouts/$id', params: { id: rollout.id } })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed')
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      <div>
        <label className="label" htmlFor="rv">Version</label>
        <select id="rv" className="input w-40" value={version} onChange={(e) => setVersion(e.target.value)}>
          {releases.map((r) => (
            <option key={r.id} value={r.version}>
              {r.version}
              {r.healthFaultRate ? ' (unhealthy demo)' : ''}
            </option>
          ))}
        </select>
      </div>
      <div>
        <label className="label" htmlFor="mu">Max unavailable</label>
        <input id="mu" type="number" min={1} max={10} className="input w-28" value={maxUnavailable} onChange={(e) => setMax(Number(e.target.value))} />
      </div>
      <div>
        <label className="label" htmlFor="bk">Bake (s)</label>
        <input id="bk" type="number" min={0} max={120} className="input w-24" value={bake} onChange={(e) => setBake(Number(e.target.value))} />
      </div>
      <button type="submit" className="btn-primary" disabled={!canAct || !version}>
        Start canary
      </button>
      {!canAct && <ViewerNote />}
      {error && <p className="w-full text-sm text-rose-800">{error}</p>}
    </form>
  )
}
