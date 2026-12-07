import { createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { LogoIcon } from '@/components/icons'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/login')({ component: LoginPage })

function LoginPage() {
  const login = useAuthStore((s) => s.login)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await login(username, password)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-ink-900 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2 text-brass-300">
          <LogoIcon className="h-10 w-10" />
          <span className="text-3xl font-semibold tracking-tight text-white">Rookery</span>
        </div>
        <form onSubmit={submit} className="space-y-3 rounded-xl bg-white p-6 shadow-xl">
          <h1 className="text-lg font-semibold">Sign in to play</h1>
          <label className="block text-sm">
            Username
            <input name="username" value={username} onChange={(e) => setUsername(e.target.value)} className="mt-1 w-full rounded-md border border-ink-200 px-3 py-2" autoComplete="username" />
          </label>
          <label className="block text-sm">
            Password
            <input name="password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} className="mt-1 w-full rounded-md border border-ink-200 px-3 py-2" autoComplete="current-password" />
          </label>
          {error && <p className="text-sm text-rose-600">{error}</p>}
          <button type="submit" disabled={busy} className="btn-primary w-full py-2">
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <p className="text-xs text-ink-400">Demo players: alice, bob, carol (and admin). Password: password123.</p>
        </form>
      </div>
    </main>
  )
}
