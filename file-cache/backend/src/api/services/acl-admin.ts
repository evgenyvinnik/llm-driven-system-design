/**
 * Namespace and grant administration. Every change runs in one transaction
 * that also bumps `acl_state.version` and writes the audit row; after commit
 * the API publishes the new version on Valkey so nodes reload at once. If the
 * publish is lost, nodes still see the version within ACL_POLL_MS.
 * @module api/services/acl-admin
 */
import type { PoolClient } from 'pg'
import type { Redis } from 'ioredis'
import { pool } from '../../shared/db.js'
import { HttpError } from '../../shared/errors.js'
import { keys } from '../../shared/redis.js'

export interface NamespaceDto {
  name: string
  displayName: string
  description: string
  maxAgeSeconds: number
  staleIfErrorSeconds: number
  updatedAt: string
  grants: { id: number; principalType: string; principal: string; grantedBy: string | null; createdAt: string }[]
}

interface NsRow {
  name: string
  display_name: string
  description: string
  max_age_seconds: number
  stale_if_error_seconds: number
  updated_at: Date
}
interface GrantRow {
  id: string
  namespace: string
  principal_type: string
  principal: string
  granted_by: string | null
  created_at: Date
}

export async function listNamespaces(): Promise<{ version: number; namespaces: NamespaceDto[] }> {
  const [ns, grants, v] = await Promise.all([
    pool.query<NsRow>('SELECT * FROM namespaces ORDER BY name'),
    pool.query<GrantRow>('SELECT * FROM namespace_grants ORDER BY namespace, principal_type, principal'),
    pool.query<{ version: string }>('SELECT version FROM acl_state WHERE id = 1'),
  ])
  return {
    version: Number(v.rows[0]?.version ?? 0),
    namespaces: ns.rows.map((n) => ({
      name: n.name,
      displayName: n.display_name,
      description: n.description,
      maxAgeSeconds: n.max_age_seconds,
      staleIfErrorSeconds: n.stale_if_error_seconds,
      updatedAt: n.updated_at.toISOString(),
      grants: grants.rows
        .filter((g) => g.namespace === n.name)
        .map((g) => ({ id: Number(g.id), principalType: g.principal_type, principal: g.principal, grantedBy: g.granted_by, createdAt: g.created_at.toISOString() })),
    })),
  }
}

export async function readableNamespaces(user: { userId: string; tenant: string; role: string }): Promise<string[]> {
  const r = await pool.query<{ name: string }>(
    `SELECT n.name FROM namespaces n
      WHERE $3 = 'admin' OR EXISTS (
        SELECT 1 FROM namespace_grants g WHERE g.namespace = n.name
          AND ((g.principal_type = 'user' AND g.principal = $1) OR (g.principal_type = 'tenant' AND g.principal = $2)))
      ORDER BY n.name`,
    [user.userId, user.tenant, user.role],
  )
  return r.rows.map((x) => x.name)
}

async function change<T>(redis: Redis, actor: string, action: string, target: string, detail: Record<string, unknown>, fn: (c: PoolClient) => Promise<T>): Promise<{ result: T; version: number }> {
  const client = await pool.connect()
  let version: number
  let result: T
  try {
    await client.query('BEGIN')
    result = await fn(client)
    const v = await client.query<{ version: string }>('UPDATE acl_state SET version = version + 1, updated_at = now() WHERE id = 1 RETURNING version')
    version = Number(v.rows[0].version)
    await client.query('INSERT INTO audit_log (actor, action, target, detail) VALUES ($1,$2,$3,$4)', [actor, action, target, JSON.stringify({ ...detail, aclVersion: version })])
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
  await redis.publish(keys.aclChannel, String(version)).catch(() => undefined)
  return { result, version }
}

export function updatePolicy(redis: Redis, actor: string, name: string, patch: { maxAgeSeconds?: number; staleIfErrorSeconds?: number }) {
  return change(redis, actor, 'namespace.policy', name, patch, async (c) => {
    const r = await c.query(
      `UPDATE namespaces SET max_age_seconds = COALESCE($2, max_age_seconds), stale_if_error_seconds = COALESCE($3, stale_if_error_seconds), updated_at = now()
        WHERE name = $1`,
      [name, patch.maxAgeSeconds ?? null, patch.staleIfErrorSeconds ?? null],
    )
    if (r.rowCount === 0) throw new HttpError(404, 'NOT_FOUND', `no namespace ${name}`)
  })
}

export function addGrant(redis: Redis, actor: string, name: string, principalType: 'user' | 'tenant', principal: string) {
  return change(redis, actor, 'grant.add', name, { principalType, principal }, async (c) => {
    const ns = await c.query('SELECT 1 FROM namespaces WHERE name = $1', [name])
    if (ns.rowCount === 0) throw new HttpError(404, 'NOT_FOUND', `no namespace ${name}`)
    await c.query(
      `INSERT INTO namespace_grants (namespace, principal_type, principal, granted_by) VALUES ($1,$2,$3,$4)
       ON CONFLICT (namespace, principal_type, principal) DO NOTHING`,
      [name, principalType, principal, actor],
    )
  })
}

export function revokeGrant(redis: Redis, actor: string, name: string, grantId: number) {
  return change(redis, actor, 'grant.revoke', name, { grantId }, async (c) => {
    const r = await c.query<GrantRow>('DELETE FROM namespace_grants WHERE id = $1 AND namespace = $2 RETURNING *', [grantId, name])
    if (r.rowCount === 0) throw new HttpError(404, 'NOT_FOUND', 'no such grant')
    return { principalType: r.rows[0].principal_type, principal: r.rows[0].principal }
  })
}

export async function audit(actor: string, action: string, target: string, detail: Record<string, unknown>): Promise<void> {
  await pool.query('INSERT INTO audit_log (actor, action, target, detail) VALUES ($1,$2,$3,$4)', [actor, action, target, JSON.stringify(detail)]).catch(() => undefined)
}

export async function recentAudit(limit = 30) {
  const r = await pool.query<{ id: string; actor: string; action: string; target: string; detail: Record<string, unknown>; created_at: Date }>(
    'SELECT * FROM audit_log ORDER BY created_at DESC, id DESC LIMIT $1',
    [limit],
  )
  return r.rows.map((a) => ({ id: Number(a.id), actor: a.actor, action: a.action, target: a.target, detail: a.detail, createdAt: a.created_at.toISOString() }))
}
