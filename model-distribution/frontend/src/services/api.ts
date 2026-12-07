/**
 * Typed API client. Every call goes through `request`, which turns error
 * responses into `ApiError` with the server's code, so pages can show
 * "Your role can view but not act" or "distribution already running".
 */
import type { Bounds, Distribution, EstimatorRun, EventItem, Experiment, HostsResponse, LiveResponse, Overview, Release, ReleaseDetail, Rollout, User } from '@/types'

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

async function request<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api/v1${path}`, {
      method: opts.method ?? 'GET',
      credentials: 'same-origin',
      headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'NETWORK', 'Could not reach the server')
  }
  if (response.status === 204) return undefined as T
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const err = (data as { error?: { code?: string; message?: string } }).error
    throw new ApiError(response.status, err?.code ?? 'ERROR', err?.message ?? response.statusText)
  }
  return data as T
}

const post = <T>(path: string, body: unknown = {}) => request<T>(path, { method: 'POST', body })

export const api = {
  me: () => request<{ user: User }>('/auth/me'),
  login: (username: string, password: string) => post<{ user: User }>('/auth/login', { username, password }),
  logout: () => post<void>('/auth/logout'),

  overview: () => request<Overview>('/overview'),
  events: (q: { distributionId?: string; rolloutId?: string; kinds?: string; limit?: number } = {}) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))
    return request<{ events: EventItem[] }>(`/events?${p}`)
  },

  releases: () => request<{ releases: Release[] }>('/releases'),
  release: (version: string) => request<ReleaseDetail>(`/releases/${encodeURIComponent(version)}`),
  createRelease: (b: { version: string; sizeMiB: number; chunkKiB: number; notes?: string; healthFaultRate?: number | null }) => post<{ release: Release }>('/releases', b),

  distributions: (kind = 'release') => request<{ distributions: Distribution[] }>(`/distributions?kind=${kind}`),
  live: (id: string) => request<LiveResponse>(`/distributions/${id}/live`),
  startDistribution: (b: { version: string; strategy: string; seeding: string; seedCount?: number }) => post<{ distribution: Distribution }>('/distributions', b),
  cancelDistribution: (id: string) => post<{ cancelled: boolean }>(`/distributions/${id}/cancel`),

  hosts: () => request<HostsResponse>('/hosts'),
  setCap: (id: string, mibps: number) => post(`/hosts/${id}/cap`, { mibps }),
  setFleetCap: (mibps: number) => post('/fleet/cap', { mibps }),
  setServing: (id: string, mibps: number) => post(`/hosts/${id}/serving`, { mibps }),
  setNetwork: (b: { rackLinkMiBps?: number; originMiBps?: number }) => post('/network', b),

  experiments: () => request<{ experiments: Experiment[] }>('/experiments'),
  startExperiment: (b: { name: string; kind: 'strategy' | 'seeding'; fileSizeMiB: number }) => post<{ experiment: Experiment }>('/experiments', b),

  estimator: (q: Record<string, number>) => request<{ bounds: Bounds; production: { bounds: Bounds } }>(`/estimator?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}`),
  runs: () => request<{ runs: EstimatorRun[] }>('/estimator/runs'),

  chaosHost: (id: string, action: 'kill' | 'start' | 'restart') => post(`/chaos/hosts/${id}/${action}`),
  corrupt: (id: string, mode: 'disk' | 'transit', count = 2) => post<{ chunks?: number[]; pending?: number }>(`/chaos/hosts/${id}/corrupt`, { mode, count }),
  slow: (id: string, restore = false) => post(`/chaos/hosts/${id}/slow`, restore ? { restore: true } : { mibps: 0.3 }),
  restartTracker: () => post('/chaos/tracker/restart', { delayMs: 1500 }),
  origin: (mode: 'ok' | 'down' | 'partial') => post('/chaos/origin', { mode }),

  rollouts: () => request<{ rollouts: Rollout[] }>('/rollouts'),
  rollout: (id: string) => request<{ rollout: Rollout }>(`/rollouts/${id}`),
  startRollout: (b: { version: string; maxUnavailable: number; bakeSeconds: number }) => post<{ rollout: Rollout }>('/rollouts', b),
  promote: (id: string, expectedWave: number) => post<{ rollout: Rollout }>(`/rollouts/${id}/promote`, { expectedWave }),
  rolloutAction: (id: string, action: 'pause' | 'resume' | 'rollback') => post<{ rollout: Rollout }>(`/rollouts/${id}/${action}`),
}
