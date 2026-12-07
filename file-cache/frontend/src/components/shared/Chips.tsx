import type { ReactNode } from 'react'

const TONES = {
  green: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  blue: 'bg-sky-50 text-sky-700 ring-sky-200',
  violet: 'bg-violet-50 text-violet-700 ring-violet-200',
  amber: 'bg-amber-50 text-amber-800 ring-amber-200',
  rose: 'bg-rose-50 text-rose-700 ring-rose-200',
  slate: 'bg-slate-100 text-slate-600 ring-slate-200',
  cyan: 'bg-cyan-50 text-cyan-700 ring-cyan-200',
} as const
export type Tone = keyof typeof TONES

export function Chip({ tone = 'slate', children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span title={title} className={`inline-flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[11px] font-medium ring-1 ring-inset ${TONES[tone]}`}>
      {children}
    </span>
  )
}

const CACHE_TONE: Record<string, Tone> = { HIT: 'green', COALESCED: 'cyan', REVALIDATED: 'blue', STALE: 'amber', MISS: 'violet', DENIED: 'rose', ERROR: 'rose' }

export function CacheChip({ status }: { status: string | null }) {
  return <Chip tone={CACHE_TONE[status ?? ''] ?? 'slate'}>{status ?? '—'}</Chip>
}

const STATE_TONE: Record<string, Tone> = { complete: 'green', filling: 'cyan', evicting: 'amber', transient: 'slate', failed: 'rose' }

export function StateChip({ state }: { state: string }) {
  const label = state === 'evicting' ? 'evicted, in use' : state === 'transient' ? 'streaming only' : state
  return <Chip tone={STATE_TONE[state] ?? 'slate'}>{label}</Chip>
}
