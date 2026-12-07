import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { DatabaseIcon } from '@/components/icons'
import { ErrorNote } from '@/components/shared/Notes'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createFileRoute('/login')({ component: Login })

const PEOPLE = [
  { username: 'alice', note: 'tenant A: reads tenant-a and shared' },
  { username: 'bob', note: 'tenant B: reads tenant-b and shared' },
  { username: 'admin', note: 'operator: everything, chaos, ACLs' },
]

function Login() {
  const login = useAuthStore((s) => s.login)
  const [username, setUsername] = useState('alice')
  const [password, setPassword] = useState('password123')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center justify-center gap-2">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent-600 text-white">
            <DatabaseIcon className="h-6 w-6" />
          </div>
          <div>
            <div className="text-lg font-semibold text-slate-900">File Cache</div>
            <div className="text-xs text-slate-500">whole files, verified, in front of a slow origin</div>
          </div>
        </div>
        <form
          className="card space-y-3 p-5"
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError(null)
            try {
              await login(username, password)
            } catch (err) {
              setError(err instanceof Error ? err.message : 'Sign-in failed')
            } finally {
              setBusy(false)
            }
          }}
        >
          <label className="block text-sm font-medium text-slate-700">
            Username
            <input name="username" className="input mt-1 w-full" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" />
          </label>
          <label className="block text-sm font-medium text-slate-700">
            Password
            <input name="password" type="password" className="input mt-1 w-full" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
          {error && <ErrorNote>{error}</ErrorNote>}
          <button type="submit" className="btn-primary w-full justify-center" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <ul className="mt-4 space-y-1 text-xs text-slate-500">
          {PEOPLE.map((p) => (
            <li key={p.username}>
              <button type="button" className="font-mono font-medium text-accent-700 hover:underline" onClick={() => setUsername(p.username)}>
                {p.username}
              </button>{' '}
              {p.note}
            </li>
          ))}
          <li>Password for everyone: password123</li>
        </ul>
      </div>
    </main>
  )
}
