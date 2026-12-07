/**
 * Small JSON-over-HTTP helper with a hard timeout, used for node, origin and
 * router control calls. Streaming paths use node:http directly.
 * @module shared/http-json
 */
import { describeError } from './logger.js'

export class UpstreamError extends Error {
  constructor(
    message: string,
    public status: number,
    public body?: unknown,
  ) {
    super(message)
  }
}

export async function fetchJson<T>(url: string, opts: { method?: string; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      method: opts.method ?? 'GET',
      headers: { ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 3000),
    })
  } catch (err) {
    throw new UpstreamError(`${url}: ${describeError(err)}`, 0)
  }
  const text = await res.text()
  let data: unknown
  try {
    data = text ? JSON.parse(text) : undefined
  } catch {
    data = text
  }
  if (!res.ok) throw new UpstreamError(`${url}: HTTP ${res.status}`, res.status, data)
  return data as T
}
