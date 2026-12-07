/**
 * Small HTTP helpers for process-to-process calls: JSON with a timeout and the
 * fleet token, and a listen() that survives EADDRINUSE instead of crashing.
 * @module shared/http
 */
import type { Server } from 'node:http'
import type { Express } from 'express'
import { config } from './config.js'
import { logger } from './logger.js'

export class FleetCallError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public body?: unknown,
  ) {
    super(message)
  }
}

export interface CallOptions {
  method?: string
  body?: unknown
  timeoutMs?: number
  headers?: Record<string, string>
}

export async function fleetJson<T>(url: string, opts: CallOptions = {}): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 5000)
  try {
    const res = await fetch(url, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: {
        'x-fleet-token': config.fleetToken,
        ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...opts.headers,
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    })
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | undefined)?.error
      throw new FleetCallError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? res.statusText, data)
    }
    return data as T
  } catch (err) {
    if (err instanceof FleetCallError) throw err
    const aborted = err instanceof Error && err.name === 'AbortError'
    throw new FleetCallError(0, aborted ? 'TIMEOUT' : 'UNREACHABLE', aborted ? `timeout calling ${url}` : `cannot reach ${url}`)
  } finally {
    clearTimeout(timer)
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * Listens on a port and, if it is taken (a previous instance still shutting
 * down), retries instead of crashing the process.
 */
export function listenWithRetry(app: Express, port: number, name: string, onListening?: (server: Server) => void): Promise<Server> {
  return new Promise((resolve) => {
    const attempt = (tries: number) => {
      const server = app.listen(port)
      server.once('listening', () => {
        logger.info({ port, name }, 'listening')
        onListening?.(server)
        resolve(server)
      })
      server.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'EADDRINUSE') {
          logger.warn({ port, name, tries }, 'port in use, retrying in 1s')
          setTimeout(() => attempt(tries + 1), 1000)
        } else {
          logger.error({ err, port, name }, 'listen failed')
          process.exit(1)
        }
      })
    }
    attempt(1)
  })
}
