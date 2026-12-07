import { createFileRoute } from '@tanstack/react-router'
import { Loading } from '@/components/shared/Feedback'

// The root layout redirects / to the lobby (or to sign-in) once the session is known.
export const Route = createFileRoute('/')({ component: () => <Loading /> })
