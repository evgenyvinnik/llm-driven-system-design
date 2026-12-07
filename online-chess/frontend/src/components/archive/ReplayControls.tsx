import { ChevronLeftIcon, ChevronRightIcon, ChevronsLeftIcon, ChevronsRightIcon } from '@/components/icons'

interface Props {
  ply: number
  total: number
  onChange: (ply: number) => void
}

export function ReplayControls({ ply, total, onChange }: Props) {
  const go = (p: number) => onChange(Math.max(0, Math.min(total, p)))
  return (
    <div aria-label="Replay controls" role="toolbar" className="flex items-center gap-2">
      <button type="button" className="btn-secondary" onClick={() => go(0)} aria-label="First position">
        <ChevronsLeftIcon />
      </button>
      <button type="button" className="btn-secondary" onClick={() => go(ply - 1)} aria-label="Previous move">
        <ChevronLeftIcon />
      </button>
      <input type="range" min={0} max={total} value={ply} onChange={(e) => go(Number(e.target.value))} className="flex-1 accent-plum-600" aria-label="Move slider" />
      <button type="button" className="btn-secondary" onClick={() => go(ply + 1)} aria-label="Next move">
        <ChevronRightIcon />
      </button>
      <button type="button" className="btn-secondary" onClick={() => go(total)} aria-label="Last position">
        <ChevronsRightIcon />
      </button>
      <span className="w-20 text-right font-mono text-sm text-ink-600">
        {ply}/{total}
      </span>
    </div>
  )
}
