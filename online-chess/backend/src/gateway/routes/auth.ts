/**
 * Sign in, sign out, register, and who am I.
 * @module gateway/routes/auth
 */
import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { pool } from '../../shared/db.js'
import { ah, HttpError } from '../../shared/errors.js'
import { newId } from '../../shared/ids.js'
import { keys, redis } from '../../shared/redis.js'
import { createSession, destroySession, sessionCookieOptions, userOf, requireAuth, type SessionUser } from '../../shared/auth.js'

const credentials = z.object({ username: z.string().trim().toLowerCase().min(1).max(32), password: z.string().min(1).max(200) })
const registration = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9_-]{3,32}$/, '3-32 letters, digits, - or _'),
  password: z.string().min(8).max(200),
  displayName: z.string().trim().min(1).max(40).optional(),
})

interface UserRow {
  id: string
  username: string
  display_name: string
  password_hash: string
  is_admin: boolean
  is_bot: boolean
}

const toSession = (u: UserRow): SessionUser => ({ id: u.id, username: u.username, displayName: u.display_name, isAdmin: u.is_admin })

export const authRoutes = Router()

authRoutes.post('/login', ah(async (req, res) => {
  const { username, password } = credentials.parse(req.body)
  const attempts = await redis().incr(keys.loginAttempts(username))
  if (attempts === 1) await redis().expire(keys.loginAttempts(username), 300)
  if (attempts > 30) throw new HttpError(429, 'TOO_MANY_ATTEMPTS', 'Too many sign-in attempts; wait a few minutes')
  const r = await pool.query<UserRow>('SELECT * FROM users WHERE username = $1', [username])
  const user = r.rows[0]
  if (!user || user.is_bot || !(await bcrypt.compare(password, user.password_hash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Wrong username or password')
  }
  await redis().del(keys.loginAttempts(username))
  const session = toSession(user)
  res.cookie(config.sessionCookie, await createSession(session), sessionCookieOptions())
  res.json({ user: session })
}))

authRoutes.post('/register', ah(async (req, res) => {
  const body = registration.parse(req.body)
  const hash = await bcrypt.hash(body.password, 10)
  const id = newId('u')
  const r = await pool.query<UserRow>(
    `INSERT INTO users (id, username, display_name, password_hash) VALUES ($1, $2, $3, $4)
     ON CONFLICT (username) DO NOTHING RETURNING *`,
    [id, body.username, body.displayName ?? body.username, hash],
  )
  if (r.rowCount === 0) throw new HttpError(409, 'USERNAME_TAKEN', 'That username is taken')
  const session = toSession(r.rows[0])
  res.cookie(config.sessionCookie, await createSession(session), sessionCookieOptions())
  res.status(201).json({ user: session })
}))

authRoutes.post('/logout', ah(async (req, res) => {
  if (req.sessionId) await destroySession(req.sessionId)
  res.clearCookie(config.sessionCookie, { path: '/' })
  res.json({ ok: true })
}))

authRoutes.get('/me', requireAuth, (req, res) => {
  res.json({ user: userOf(req) })
})
