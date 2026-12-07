import { Outlet, createRootRoute, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect } from 'react'
import { AppShell } from '@/components/layout/AppShell'
import { Loading } from '@/components/shared/Notes'
import { useAuthStore } from '@/stores/auth-store'

export const Route = createRootRoute({ component: Root })

const ADMIN_ONLY = ['/chaos']

function Root() {
  const user = useAuthStore((s) => s.user)
  const checked = useAuthStore((s) => s.checked)
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  const navigate = useNavigate()
  const onLogin = pathname === '/login'
  const forbidden = !!user && user.role !== 'admin' && ADMIN_ONLY.includes(pathname)

  useEffect(() => {
    void useAuthStore.getState().check()
  }, [])
  // Redirects happen in an effect, never by rendering <Navigate> while the router settles.
  useEffect(() => {
    if (!checked) return
    if (!user && !onLogin) void navigate({ to: '/login', replace: true })
    else if (user && (onLogin || forbidden)) void navigate({ to: '/', replace: true })
  }, [checked, user, onLogin, forbidden, navigate])

  if (!checked || (!user && !onLogin) || (user && (onLogin || forbidden))) return <Loading />
  if (onLogin) return <Outlet />
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  )
}
