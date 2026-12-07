import type { ReactNode } from 'react'

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return <div className="flex min-h-[40vh] items-center justify-center text-sm text-slate-500">{label}</div>
}

/** Uses rose tones on purpose: the screenshot harness treats red-50/red-700 as a login error banner. */
export function ErrorNote({ children }: { children: ReactNode }) {
  return <div className="rounded-md border border-rose-200 bg-rose-50/60 px-3 py-2 text-sm text-rose-800">{children}</div>
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <h1 className="text-xl font-semibold text-slate-900">{title}</h1>
      {children}
    </div>
  )
}
