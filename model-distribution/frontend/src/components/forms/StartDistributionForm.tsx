import { useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { ViewerNote } from '@/components/shared/Panel'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'

export function StartDistributionForm({ versions, initial }: { versions: string[]; initial?: string }) {
  const canAct = useCanAct()
  const navigate = useNavigate()
  const [version, setVersion] = useState(initial ?? versions[0] ?? '')
  const [strategy, setStrategy] = useState('rarest-first')
  const [seeding, setSeeding] = useState('broad')
  const [error, setError] = useState<string | null>(null)
  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    try {
      const { distribution } = await api.startDistribution({ version, strategy, seeding, seedCount: 2 })
      void navigate({ to: '/distributions/$id', params: { id: distribution.id } })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed')
    }
  }
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
      <div>
        <label className="label" htmlFor="dv">Version</label>
        <select id="dv" className="input w-40" value={version} onChange={(e) => setVersion(e.target.value)}>
          {versions.map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </div>
      <div>
        <label className="label" htmlFor="ds">Strategy</label>
        <select id="ds" className="input w-40" value={strategy} onChange={(e) => setStrategy(e.target.value)}>
          <option value="rarest-first">rarest-first</option>
          <option value="tree">tree fan-out</option>
          <option value="origin-only">origin only (baseline)</option>
        </select>
      </div>
      <div>
        <label className="label" htmlFor="dseed">Seeding</label>
        <select id="dseed" className="input w-44" value={seeding} onChange={(e) => setSeeding(e.target.value)}>
          <option value="broad">spread broadly</option>
          <option value="few-fast">seed 2 hosts fast</option>
        </select>
      </div>
      <button type="submit" className="btn-primary" disabled={!canAct || !version}>
        Distribute
      </button>
      {!canAct && <ViewerNote />}
      {error && <p className="w-full text-sm text-rose-800">{error}</p>}
    </form>
  )
}
