/**
 * Bearer-token guard for internal endpoints (node stats and entry admin,
 * origin chaos). Only the API routers and operators' scripts hold the token.
 * @module shared/internal-auth
 */
import type { NextFunction, Request, Response } from 'express'
import { timingSafeEqual } from 'node:crypto'
import { config } from './config.js'

export function internalHeaders(): Record<string, string> {
  return { authorization: `Bearer ${config.internalToken}` }
}

export function requireInternal(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization ?? ''
  const given = Buffer.from(header.replace(/^Bearer /, ''))
  const expected = Buffer.from(config.internalToken)
  if (given.length === expected.length && timingSafeEqual(given, expected)) return next()
  res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'internal token required' } })
}
