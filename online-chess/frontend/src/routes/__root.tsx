import { Outlet, createRootRoute, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useRef } from 'react'
import { AppShell } from '@/components/layout/AppShell'
import { Loading } from '@/components/shared/Feedback'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createRootRoute({ component: Root })

function Root() {
  const user = useAuthStore((s) => s.user)
  const checked = useAuthStore((s) => s.checked)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const navigate = useNavigate()
  const onLogin = pathname === '/login'
  // A game link should land on that game after signing in.
  const returnTo = useRef<string | null>(null)
  const wasSignedIn = useRef(false)

  useEffect(() => {
    void useAuthStore.getState().check()
  }, [])
  // Redirects happen in an effect, never by rendering <Navigate> while the router settles.
  useEffect(() => {
    if (!checked) return
    if (user) wasSignedIn.current = true
    if (!user && !onLogin) {
      if (pathname !== '/' && !wasSignedIn.current) returnTo.current = pathname
      void navigate({ to: '/login', replace: true })
    } else if (user && (onLogin || pathname === '/')) {
      const target = returnTo.current ?? '/lobby'
      returnTo.current = null
      void navigate({ to: target, replace: true })
    }
  }, [checked, user, onLogin, pathname, navigate])

  if (!checked || (!user && !onLogin) || (user && onLogin)) return <Loading />
  if (onLogin) return <Outlet />
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  )
}
