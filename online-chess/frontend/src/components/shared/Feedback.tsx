export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <main className="flex min-h-[40vh] items-center justify-center text-sm text-ink-400">
      <span className="animate-pulse">{label}</span>
    </main>
  )
}

export function ErrorNote({ message }: { message: string }) {
  return <p className="rounded-md border border-rose-200 bg-rose-50/60 px-3 py-2 text-sm text-rose-800">{message}</p>
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm text-ink-400">{children}</p>
}
