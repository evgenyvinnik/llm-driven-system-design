import { createFileRoute } from '@tanstack/react-router'
import { Loading } from '@/components/shared/Loading'

// The root layout redirects "/" to the dashboard.
export const Route = createFileRoute('/')({ component: () => <Loading /> })
