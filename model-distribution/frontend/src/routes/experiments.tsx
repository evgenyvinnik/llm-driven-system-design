import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ExperimentCard } from '@/components/experiments/ExperimentCard'
import { Panel, ViewerNote } from '@/components/shared/Panel'
import { usePolling } from '@/lib/usePolling'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'

export const Route = createFileRoute('/experiments')({ component: Experiments })

function Experiments() {
  const canAct = useCanAct()
  const { data, refresh } = usePolling(api.experiments, 2000)
  const [size, setSize] = useState(16)
  const [error, setError] = useState<string | null>(null)
  const start = (kind: 'strategy' | 'seeding') => async () => {
    setError(null)
    try {
      await api.startExperiment({ name: kind === 'strategy' ? 'Rarest-first vs tree fan-out' : 'Seed a few fast vs spread broadly', kind, fileSizeMiB: size })
      void refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed')
    }
  }
  return (
    <main className="page" data-testid="experiments">
      <Panel title="Run an experiment">
        <p className="mb-3 text-sm text-slate-600">
          Trials run one after another on the real fleet. Each trial purges the payload from every host, then distributes it with that trial&apos;s strategy. The strategy comparison adds a straggler (h05, a rack leader, cut to 0.5 MiB/s) to both strategies and an origin-only baseline.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="label" htmlFor="sz">Payload (MiB)</label>
            <input id="sz" type="number" min={4} max={64} className="input w-24" value={size} onChange={(e) => setSize(Number(e.target.value))} />
          </div>
          <button type="button" className="btn-primary" disabled={!canAct} onClick={start('strategy')}>
            Compare strategies
          </button>
          <button type="button" className="btn-secondary" disabled={!canAct} onClick={start('seeding')}>
            Compare seeding
          </button>
          {!canAct && <ViewerNote />}
        </div>
        {error && <p className="mt-2 text-sm text-rose-800">{error}</p>}
      </Panel>
      {(data?.experiments ?? []).map((e) => (
        <ExperimentCard key={e.id} e={e} />
      ))}
    </main>
  )
}
