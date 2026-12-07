/**
 * Session authentication (opaque id in an httpOnly cookie, session data in
 * Valkey), role checks for people, and the fleet token for machines.
 *
 * Roles:
 * - release_engineer: creates releases, starts distributions, experiments and rollouts, uses chaos
 * - viewer: reads everything, changes nothing
 * - admin: everything, plus the forged-manifest test hook
 * @module shared/auth
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { config } from './config.js'
import { getRedis, keys } from './cache.js'
import { HttpError } from './errors.js'

export type Role = 'release_engineer' | 'viewer' | 'admin'

export interface SessionUser {
  id: string
  username: string
  displayName: string
  role: Role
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
  await getRedis().set(keys.session(id), JSON.stringify(user), 'EX', config.sessionTtlSeconds)
  return id
}

export async function destroySession(id: string): Promise<void> {
  await getRedis().del(keys.session(id))
}

export async function loadSession(id: string): Promise<SessionUser | null> {
  const raw = await getRedis().get(keys.session(id))
  return raw ? (JSON.parse(raw) as SessionUser) : null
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
    const user = await loadSession(id)
    if (user) {
      req.user = user
      req.sessionId = id
    }
  }
  next()
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue'))
    return
  }
  next()
}

/** Allows only the listed roles. Admin is always allowed. */
export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const role = req.user?.role
    if (!role) {
      next(new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue'))
      return
    }
    if (role !== 'admin' && !roles.includes(role)) {
      next(new HttpError(403, 'FORBIDDEN', 'Your role can view but not act'))
      return
    }
    next()
  }
}

/** Only release engineers and admins change anything. */
export const requireActor = requireRole('release_engineer')

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/** Data-plane calls between tracker, origin, hosts and the control plane. */
export function requireFleetToken(req: Request, _res: Response, next: NextFunction): void {
  const got = req.get('x-fleet-token')
  if (!got || !safeEqual(got, config.fleetToken)) {
    next(new HttpError(401, 'BAD_FLEET_TOKEN', 'Missing or invalid X-Fleet-Token'))
    return
  }
  next()
}
