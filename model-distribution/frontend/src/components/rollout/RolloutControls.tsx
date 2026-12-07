import { useState } from 'react'
import { PauseIcon, PlayIcon, RocketIcon, UndoIcon } from '@/components/icons'
import { ViewerNote } from '@/components/shared/Panel'
import { api } from '@/services/api'
import { useCanAct } from '@/stores/useCanAct'
import type { Rollout } from '@/types'

export function RolloutControls({ rollout, onChange }: { rollout: Rollout; onChange: () => void }) {
  const canAct = useCanAct()
  const [error, setError] = useState<string | null>(null)
  const run = (fn: () => Promise<unknown>) => async () => {
    setError(null)
    try {
      await fn()
      onChange()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'failed')
    }
  }
  const s = rollout.status
  const live = !['completed', 'rolled_back', 'cancelled'].includes(s)
  return (
    <div className="space-y-2" aria-label="Rollout controls">
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary" disabled={!canAct || s !== 'awaiting_promotion'} onClick={run(() => api.promote(rollout.id, rollout.currentWave))}>
          <RocketIcon /> Promote past wave {rollout.currentWave}
        </button>
        {s === 'paused' ? (
          <button type="button" className="btn-secondary" disabled={!canAct} onClick={run(() => api.rolloutAction(rollout.id, 'resume'))}>
            <PlayIcon /> Resume
          </button>
        ) : (
          <button type="button" className="btn-secondary" disabled={!canAct || !['running', 'awaiting_promotion'].includes(s)} onClick={run(() => api.rolloutAction(rollout.id, 'pause'))}>
            <PauseIcon /> Pause
          </button>
        )}
        <button type="button" className="btn-danger" disabled={!canAct || !live || s === 'rolling_back'} onClick={run(() => api.rolloutAction(rollout.id, 'rollback'))}>
          <UndoIcon /> Roll back
        </button>
      </div>
      {!canAct && <ViewerNote />}
      {error && <p className="text-sm text-rose-800">{error}</p>}
    </div>
  )
}
