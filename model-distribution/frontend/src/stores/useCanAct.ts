import { useAuthStore } from './auth-store'

/** Viewers see every control disabled; the server refuses them anyway. */
export function useCanAct(): boolean {
  return useAuthStore((s) => s.user?.role !== 'viewer')
}

export function useIsAdmin(): boolean {
  return useAuthStore((s) => s.user?.role === 'admin')
}
