/**
 * Structured JSON logging (pino). LOG_LEVEL=silent in tests.
 * @module shared/logger
 */
import pino from 'pino'

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { svc: process.env.SERVICE_NAME || 'file-cache', pid: process.pid },
})

/** Node's AggregateError for ECONNREFUSED has an empty message, so describe errors by code and inner errors too. */
export function describeError(err: unknown): string {
  if (!err) return 'unknown error'
  const e = err as { message?: string; code?: string; errors?: unknown[]; cause?: unknown }
  if (e.message) return e.code ? `${e.code}: ${e.message}` : e.message
  if (e.code) return e.code
  if (Array.isArray(e.errors) && e.errors.length > 0) return describeError(e.errors[0])
  if (e.cause) return describeError(e.cause)
  return String(err)
}
