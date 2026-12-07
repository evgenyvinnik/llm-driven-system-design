/**
 * Session authentication: an opaque id in an httpOnly cookie, the user in Valkey.
 * The WebSocket upgrade reads the same cookie, so a socket's identity always comes
 * from the session and never from anything the client sends on the socket.
 * @module shared/auth
 */
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { NextFunction, Request, Response } from 'express'
import { parse as parseCookie } from 'cookie'
import { config } from './config.js'
import { keys, redis } from './redis.js'
import { HttpError } from './errors.js'

export interface SessionUser {
  id: string
  username: string
  displayName: string
  isAdmin: boolean
}

declare global {
  namespace Express {
    interface Request {
      user?: SessionUser
      sessionId?: string
    }
  }
}

export async function createSession(user: SessionUser): Promise<string> {
  const id = randomBytes(32).toString('base64url')
  await redis().set(keys.session(id), JSON.stringify(user), 'EX', config.sessionTtlSeconds)
  return id
}

export async function destroySession(id: string): Promise<void> {
  await redis().del(keys.session(id))
}

export async function sessionUser(sessionId: string | undefined): Promise<SessionUser | null> {
  if (!sessionId) return null
  const raw = await redis().get(keys.session(sessionId)).catch(() => null)
  return raw ? (JSON.parse(raw) as SessionUser) : null
}

/** For the WebSocket upgrade: the session named by the Cookie header, or null. */
export async function userFromUpgrade(req: IncomingMessage): Promise<SessionUser | null> {
  const header = req.headers.cookie
  if (!header) return null
  const cookies = parseCookie(header)
  return sessionUser(cookies[config.sessionCookie])
}

export function sessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    maxAge: config.sessionTtlSeconds * 1000,
    path: '/',
  }
}

/** Attaches req.user when a valid session cookie is present. Never rejects. */
export async function attachUser(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const id = req.cookies?.[config.sessionCookie]
  if (typeof id === 'string' && id.length > 0) {
    const user = await sessionUser(id)
    if (user) {
      req.user = user
      req.sessionId = id
    }
  }
  next()
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue'))
  next()
}

export function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) return next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue'))
  if (!req.user.isAdmin) return next(new HttpError(403, 'FORBIDDEN', 'Admins only'))
  next()
}

export function userOf(req: Request): SessionUser {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue')
  return req.user
}
