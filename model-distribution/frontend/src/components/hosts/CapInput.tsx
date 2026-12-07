import { useState } from 'react'

export function CapInput({ value, disabled, onSet, label }: { value: number | null; disabled: boolean; onSet: (v: number) => Promise<unknown>; label: string }) {
  const [v, setV] = useState(String(value ?? 4))
  const [busy, setBusy] = useState(false)
  return (
    <span className="inline-flex items-center gap-1">
      <input aria-label={label} type="number" step="0.1" min={0.1} max={16} className="input w-16 px-1.5 py-0.5 text-xs" value={v} onChange={(e) => setV(e.target.value)} disabled={disabled} />
      <button
        type="button"
        className="btn-secondary px-2 py-0.5 text-xs"
        disabled={disabled || busy}
        onClick={async () => {
          setBusy(true)
          await onSet(Number(v)).catch(() => undefined)
          setBusy(false)
        }}
      >
        set
      </button>
    </span>
  )
}
