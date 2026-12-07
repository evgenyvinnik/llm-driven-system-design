/**
 * HTTP errors with a stable machine-readable code, and the Express error handler.
 * @module shared/errors
 */
import type { NextFunction, Request, Response } from 'express'
import { ZodError } from 'zod'
import { logger } from './logger.js'

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction): void {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } })
    return
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: 'INVALID_REQUEST', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') } })
    return
  }
  logger.error({ err }, 'unhandled error')
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something failed on our side' } })
}

/** Wraps an async handler so rejections reach the error handler. */
export function ah<T extends Request>(fn: (req: T, res: Response) => Promise<unknown>) {
  return (req: T, res: Response, next: NextFunction) => {
    fn(req, res).catch(next)
  }
}
