import type { Rollout } from '@/types'

const HOST_TONE: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-600 border-slate-200',
  activating: 'bg-sky-100 text-sky-800 border-sky-300',
  healthy: 'bg-teal-100 text-teal-800 border-teal-300',
  failed: 'bg-rose-100 text-rose-800 border-rose-300',
  skipped: 'bg-slate-50 text-slate-400 border-dashed border-slate-300',
  rolling_back: 'bg-orange-100 text-orange-800 border-orange-300',
  rolled_back: 'bg-orange-50 text-orange-800 border-orange-300',
}

/** Waves left to right, a canary first; each host shows its rollout state. */
export function WaveTimeline({ rollout, compact = false }: { rollout: Rollout; compact?: boolean }) {
  const byHost = new Map(rollout.hosts.map((h) => [h.hostId, h]))
  return (
    <div className="flex gap-2 overflow-x-auto" aria-label="Rollout waves">
      {rollout.waves.map((wave, i) => {
        const current = i === rollout.currentWave && !['completed', 'rolled_back'].includes(rollout.status)
        const done = wave.every((id) => ['healthy', 'skipped'].includes(byHost.get(id)?.status ?? ''))
        return (
          <div key={i} className={`min-w-[150px] flex-1 rounded-lg border p-2 ${current ? 'border-accent-500 bg-accent-50' : 'border-slate-200 bg-white'}`}>
            <div className="mb-1 flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-700">{i === 0 ? 'Wave 0 · canary' : `Wave ${i}`}</span>
              <span className="text-slate-500">{done ? 'done' : current ? 'now' : `${wave.length} hosts`}</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {wave.map((id) => {
                const h = byHost.get(id)
                const status = h?.status ?? 'pending'
                return (
                  <span key={id} title={h?.reason ?? status} className={`rounded border px-1.5 py-0.5 font-mono text-xs ${HOST_TONE[status] ?? HOST_TONE.pending}`}>
                    {id}
                    {!compact && status !== 'pending' && <span className="ml-1 font-sans">{status.replace('_', ' ')}</span>}
                  </span>
                )
              })}
            </div>
          </div>
        )
      })}
    </div>
  )
}
