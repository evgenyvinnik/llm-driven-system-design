/**
 * Typed API client. Every call goes through `request`, which turns error
 * responses into ApiError with the server's code.
 */
import type { AuditItem, CacheEntry, Dashboard, NamespacesResponse, OriginInfo, AccessRecord, ReadOutcome, SimParams, SimResult, User } from '@/types'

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
      headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'NETWORK', 'Could not reach the server')
  }
  if (response.status === 204) return undefined as T
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = data?.error ?? {}
    throw new ApiError(response.status, error.code ?? 'HTTP_ERROR', error.message ?? response.statusText)
  }
  return data as T
}

/** Reads a file through the router and reports what the cache said (the body is counted, not kept). */
async function readFile(path: string, range?: string): Promise<ReadOutcome> {
  const started = performance.now()
  try {
    const res = await fetch(`/api/v1/files/${path}`, { credentials: 'same-origin', headers: range ? { Range: range } : {} })
    let bytes = 0
    let error: string | null = null
    if (res.ok && res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
      }
    } else {
      const body = await res.json().catch(() => ({}))
      error = body?.error?.message ?? res.statusText
    }
    return {
      at: Date.now(),
      path,
      status: res.status,
      cache: res.headers.get('x-cache'),
      node: res.headers.get('x-cache-node'),
      route: res.headers.get('x-cache-route'),
      bytes,
      ms: Math.round(performance.now() - started),
      etag: res.headers.get('etag'),
      policy: res.headers.get('x-cache-policy'),
      stale: res.headers.get('x-cache-stale-seconds'),
      error,
    }
  } catch (err) {
    return { at: Date.now(), path, status: 0, cache: null, node: null, route: null, bytes: 0, ms: Math.round(performance.now() - started), etag: null, policy: null, stale: null, error: (err as Error).message }
  }
}

export const api = {
  login: (username: string, password: string) => request<{ user: User }>('/auth/login', { method: 'POST', body: { username, password } }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  me: () => request<{ user: User }>('/auth/me'),
  dashboard: () => request<Dashboard>('/dashboard'),
  entries: (q: { ns?: string; state?: string; node?: string; q?: string }) => {
    const p = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][])
    return request<{ total: number; entries: CacheEntry[] }>(`/entries?${p}`)
  },
  reads: (limit = 120) => request<{ records: AccessRecord[] }>(`/reads?limit=${limit}`),
  originObjects: (ns: string) => request<{ namespace: string; objects: { path: string; size: number; etag: string; owner: string | null }[] }>(`/origin/objects?ns=${encodeURIComponent(ns)}`),
  readFile,
  entryAction: (node: string, id: string, action: 'pin' | 'unpin' | 'evict') => request<{ ok: boolean }>(`/admin/entries/${node}/${encodeURIComponent(id)}/${action}`, { method: 'POST' }),
  namespaces: () => request<NamespacesResponse>('/namespaces'),
  updatePolicy: (name: string, body: { maxAgeSeconds?: number; staleIfErrorSeconds?: number }) => request<{ aclVersion: number }>(`/admin/namespaces/${name}`, { method: 'PATCH', body }),
  addGrant: (name: string, principalType: 'user' | 'tenant', principal: string) => request<{ aclVersion: number }>(`/admin/namespaces/${name}/grants`, { method: 'POST', body: { principalType, principal } }),
  revokeGrant: (name: string, id: number) => request<{ aclVersion: number; boundMs: number }>(`/admin/namespaces/${name}/grants/${id}`, { method: 'DELETE' }),
  audit: () => request<{ audit: AuditItem[] }>('/admin/audit'),
  chaos: () => request<OriginInfo>('/admin/chaos'),
  setChaos: (body: { arm?: { name: string; count: number; pathFilter?: string | null }; disarmAll?: boolean; latencyMs?: number; bandwidthBps?: number }) => request('/admin/chaos', { method: 'POST', body }),
  mutate: (ns: string, path: string) => request<{ etag: string; version: number }>('/admin/origin/mutate', { method: 'POST', body: { ns, path } }),
  resetStats: () => request('/admin/stats/reset', { method: 'POST' }),
  simulate: (params: SimParams) => request<SimResult>('/sim/run', { method: 'POST', body: params }),
}
