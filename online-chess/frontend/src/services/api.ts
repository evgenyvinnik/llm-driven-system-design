/** REST client. Every call sends the session cookie; errors carry the server's code. */
import type { AdminOverview, Game, GameSummary, Move, Profile, QueueSize, RangeParams, Ticket, TimeControl, User } from '@/types'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/v1${path}`, {
    method,
    credentials: 'include',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? 'ERROR', json?.error?.message ?? res.statusText)
  return json as T
}

export const api = {
  me: () => call<{ user: User }>('GET', '/auth/me'),
  login: (username: string, password: string) => call<{ user: User }>('POST', '/auth/login', { username, password }),
  logout: () => call<{ ok: true }>('POST', '/auth/logout'),

  timeControls: () => call<{ timeControls: TimeControl[] }>('GET', '/time-controls'),
  queues: () => call<{ queues: QueueSize[]; params: RangeParams }>('GET', '/seeks/queues'),
  seek: (timeControl: string) => call<{ ticket: Ticket; params: RangeParams }>('POST', '/seeks', { timeControl }),
  mySeek: () => call<{ ticket: Ticket | null; params: RangeParams }>('GET', '/seeks/mine'),
  cancelSeek: () => call<{ cancelled: boolean }>('DELETE', '/seeks/mine'),

  liveGames: () => call<{ games: GameSummary[] }>('GET', '/games/live'),
  myActiveGames: () => call<{ games: GameSummary[] }>('GET', '/games/mine/active'),
  archive: (user?: string) => call<{ games: GameSummary[] }>('GET', `/games${user ? `?user=${encodeURIComponent(user)}` : ''}`),
  game: (id: string) => call<{ game: Game; moves: Move[]; delayed: boolean }>('GET', `/games/${encodeURIComponent(id)}`),
  playBot: (timeControl: string, bot: string) => call<{ gameId: string }>('POST', '/games/bot', { timeControl, bot }),

  profile: (username: string) => call<Profile>('GET', `/users/${encodeURIComponent(username)}`),

  chaosLatency: (ms: number) => call<{ latencyMs: number }>('POST', '/chaos/latency', { ms }),
  chaosMe: () => call<{ latencyMs: number }>('GET', '/chaos/me'),
  chaosDrop: () => call<{ dropped: boolean }>('POST', '/chaos/drop', {}),

  adminOverview: () => call<AdminOverview>('GET', '/admin/overview'),
  adminCrash: (instanceId: string) => call<{ status: string }>('POST', `/admin/instances/${encodeURIComponent(instanceId)}/crash`),
}
