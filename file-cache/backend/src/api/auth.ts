/**
 * Session authentication: an opaque id in an httpOnly cookie, the session in
 * Valkey. The router authenticates; the cache node authorizes (it receives a
 * signed identity, never the cookie).
 * @module api/auth
 */
import { randomBytes } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import type { Redis } from 'ioredis'
import { config } from '../shared/config.js'
import { HttpError } from '../shared/errors.js'
import type { Identity } from '../shared/identity.js'
import { keys } from '../shared/redis.js'

export interface SessionUser extends Identity {
  displayName: string
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser
    }
  }
}

export async function createSession(redis: Redis, user: SessionUser): Promise<string> {
  const id = randomBytes(24).toString('base64url')
  await redis.set(keys.session(id), JSON.stringify(user), 'EX', config.sessionTtlSeconds)
  return id
}

export async function destroySession(redis: Redis, id: string | undefined): Promise<void> {
  if (id) await redis.del(keys.session(id))
}

export function sessionMiddleware(redis: Redis) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const id = req.cookies?.[config.sessionCookie] as string | undefined
    if (id) {
      try {
        const raw = await redis.get(keys.session(id))
        if (raw) req.user = JSON.parse(raw) as SessionUser
      } catch {
        /* Valkey down: treated as signed out */
      }
    }
    next()
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in first'))
  next()
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in first'))
  if (req.user.role !== 'admin') return next(new HttpError(403, 'FORBIDDEN', 'Admins only'))
  next()
}
