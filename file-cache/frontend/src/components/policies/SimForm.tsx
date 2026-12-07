import { PlayIcon } from '@/components/icons'
import type { SimParams } from '@/types'

const FIELDS: { key: keyof SimParams; label: string; step: number }[] = [
  { key: 'capacityMb', label: 'Cache size (MiB)', step: 32 },
  { key: 'zipfS', label: 'Zipf skew s', step: 0.05 },
  { key: 'scanFiles', label: 'Scan files', step: 1 },
  { key: 'scanFileMb', label: 'Scan file size (MiB)', step: 16 },
  { key: 'requests', label: 'Requests', step: 10000 },
  { key: 'seed', label: 'Seed', step: 1 },
]

export function SimForm({ params, onChange, onRun, busy }: { params: SimParams; onChange: (p: SimParams) => void; onRun: () => void; busy: boolean }) {
  return (
    <form
      className="card flex flex-wrap items-end gap-3 p-4"
      aria-label="Simulation parameters"
      onSubmit={(e) => {
        e.preventDefault()
        onRun()
      }}
    >
      {FIELDS.map((f) => (
        <label key={f.key} className="text-xs font-medium text-slate-600">
          {f.label}
          <input className="input mt-1 block w-32 tabular-nums" type="number" step={f.step} value={params[f.key]} onChange={(e) => onChange({ ...params, [f.key]: Number(e.target.value) })} />
        </label>
      ))}
      <button type="submit" className="btn-primary" disabled={busy}>
        <PlayIcon className="h-3.5 w-3.5" /> {busy ? 'Running…' : 'Run simulation'}
      </button>
    </form>
  )
}
