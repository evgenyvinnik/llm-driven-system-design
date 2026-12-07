/**
 * The identity a router forwards to a cache node. The router authenticates the
 * session; the node authorizes every request itself, so it needs to know who is
 * asking without trusting an unsigned header. The token is an HMAC over a
 * short-lived claim, so a client that reaches a node directly can't forge one.
 * @module shared/identity
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export interface Identity {
  userId: string
  username: string
  tenant: string
  role: 'member' | 'admin'
}

interface Claim extends Identity {
  exp: number
}

function mac(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('base64url')
}

export function signIdentity(identity: Identity, secret: string, ttlSeconds: number, now = Date.now()): string {
  const claim: Claim = { ...identity, exp: Math.floor(now / 1000) + ttlSeconds }
  const body = Buffer.from(JSON.stringify(claim)).toString('base64url')
  return `${body}.${mac(secret, body)}`
}

export function verifyIdentity(token: string | undefined, secret: string, now = Date.now()): Identity | null {
  if (!token) return null
  const dot = token.lastIndexOf('.')
  if (dot <= 0) return null
  const body = token.slice(0, dot)
  const given = Buffer.from(token.slice(dot + 1))
  const expected = Buffer.from(mac(secret, body))
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    const claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Claim
    if (typeof claim.exp !== 'number' || claim.exp * 1000 < now) return null
    if (!claim.userId || !claim.tenant || (claim.role !== 'member' && claim.role !== 'admin')) return null
    return { userId: claim.userId, username: claim.username, tenant: claim.tenant, role: claim.role }
  } catch {
    return null
  }
}
