/**
 * POST /auth/login, POST /auth/logout, GET /auth/me
 * @module api/routes/auth
 */
import bcrypt from 'bcryptjs'
import { Router } from 'express'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../shared/config.js'
import { pool } from '../../shared/db.js'
import { HttpError, wrap } from '../../shared/errors.js'
import { createSession, destroySession, requireAuth, type SessionUser } from '../auth.js'
import { readableNamespaces } from '../services/acl-admin.js'

interface UserRow {
  id: string
  username: string
  display_name: string
  password_hash: string
  tenant: string
  role: 'member' | 'admin'
}

export function authRoutes(redis: Redis) {
  const r = Router()
  r.post(
    '/login',
    wrap(async (req, res) => {
      const { username, password } = z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(200) }).parse(req.body)
      const row = (await pool.query<UserRow>('SELECT * FROM users WHERE username = $1', [username])).rows[0]
      if (!row || !(await bcrypt.compare(password, row.password_hash))) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong username or password')
      const user: SessionUser = { userId: row.id, username: row.username, displayName: row.display_name, tenant: row.tenant, role: row.role }
      const sid = await createSession(redis, user)
      res.cookie(config.sessionCookie, sid, { httpOnly: true, sameSite: 'lax', maxAge: config.sessionTtlSeconds * 1000 })
      res.json({ user: { ...user, namespaces: await readableNamespaces(user) } })
    }),
  )
  r.post(
    '/logout',
    wrap(async (req, res) => {
      await destroySession(redis, req.cookies?.[config.sessionCookie])
      res.clearCookie(config.sessionCookie)
      res.status(204).end()
    }),
  )
  r.get(
    '/me',
    requireAuth,
    wrap(async (req, res) => {
      res.json({ user: { ...req.user!, namespaces: await readableNamespaces(req.user!) } })
    }),
  )
  return r
}
