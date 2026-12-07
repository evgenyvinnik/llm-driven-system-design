/**
 * Tiny API client for the load generator and the demo story: cookie login,
 * JSON calls, and streamed file reads that report what the cache said.
 * @module demo/client
 */
export const API = process.env.API_URL || 'http://localhost:3000'

export interface Session {
  user: string
  cookie: string
}

export async function login(user: string, password = 'password123'): Promise<Session> {
  const res = await fetch(`${API}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user, password }) })
  if (!res.ok) throw new Error(`login ${user}: HTTP ${res.status}`)
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  return { user, cookie }
}

export async function api<T>(s: Session, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}/api/v1${path}`, {
    method,
    headers: { cookie: s.cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 200)}`)
  return (text ? JSON.parse(text) : undefined) as T
}

export interface ReadResult {
  status: number
  cache: string | null
  node: string | null
  route: string | null
  bytes: number
  ms: number
  headers: Headers
  error: string | null
}

/** Reads a file through the router. `bytesPerSecond` reads slowly; `signal` cancels. */
export async function read(s: Session, path: string, opts: { range?: string; bytesPerSecond?: number; signal?: AbortSignal; headers?: Record<string, string> } = {}): Promise<ReadResult> {
  const started = Date.now()
  const headers: Record<string, string> = { cookie: s.cookie, ...(opts.headers ?? {}) }
  if (opts.range) headers.range = opts.range
  let bytes = 0
  try {
    const res = await fetch(`${API}/api/v1/files/${path}`, { headers, signal: opts.signal })
    const out = { status: res.status, cache: res.headers.get('x-cache'), node: res.headers.get('x-cache-node'), route: res.headers.get('x-cache-route'), headers: res.headers }
    if (res.body) {
      const reader = res.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
        if (opts.bytesPerSecond) await new Promise((r) => setTimeout(r, (value.length / opts.bytesPerSecond!) * 1000))
      }
    }
    return { ...out, bytes, ms: Date.now() - started, error: null }
  } catch (err) {
    return { status: 0, cache: null, node: null, route: null, headers: new Headers(), bytes, ms: Date.now() - started, error: (err as Error).message }
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
