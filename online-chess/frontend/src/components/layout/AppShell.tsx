import { Link } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { LogoIcon } from '@/components/icons'
import { useAuthStore } from '@/stores/auth-store'

const linkClass = 'rounded-md px-2.5 py-1.5 text-sm text-ink-200 hover:bg-ink-800 hover:text-white'
const activeClass = 'bg-ink-800 text-brass-300'

/** Sticky top nav; the document scrolls (full-page screenshots capture everything). */
export function AppShell({ children }: { children: ReactNode }) {
  const user = useAuthStore((s) => s.user)!
  const logout = useAuthStore((s) => s.logout)
  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-20 border-b border-ink-800 bg-ink-900">
        <nav className="mx-auto flex max-w-7xl items-center gap-1 px-4 py-2">
          <Link to="/lobby" className="mr-4 flex items-center gap-2 text-brass-300">
            <LogoIcon className="h-6 w-6" />
            <span className="text-lg font-semibold tracking-tight text-white">Rookery</span>
          </Link>
          <Link to="/lobby" className={linkClass} activeProps={{ className: activeClass }}>
            Lobby
          </Link>
          <Link to="/archive" className={linkClass} activeProps={{ className: activeClass }}>
            Archive
          </Link>
          <Link to="/profile/$username" params={{ username: user.username }} className={linkClass} activeProps={{ className: activeClass }}>
            Profile
          </Link>
          {user.isAdmin && (
            <Link to="/admin" className={linkClass} activeProps={{ className: activeClass }}>
              Admin
            </Link>
          )}
          <div className="ml-auto flex items-center gap-3 text-sm text-ink-200">
            <span>
              Signed in as <strong className="text-white">{user.displayName}</strong>
            </span>
            <button type="button" onClick={() => void logout()} className="rounded-md px-2 py-1 hover:bg-ink-800">
              Sign out
            </button>
          </div>
        </nav>
      </header>
      {children}
    </div>
  )
}
