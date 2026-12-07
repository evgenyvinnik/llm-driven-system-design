import type { ReactNode } from 'react'

export function Panel({ title, right, children, className = '' }: { title: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      <header className="flex items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
        <h2 className="panel-title">{title}</h2>
        {right}
      </header>
      <div className="p-3">{children}</div>
    </section>
  )
}

export function ViewerNote() {
  return <p className="text-xs text-slate-500">You are signed in as a viewer: you can see everything but not act.</p>
}
