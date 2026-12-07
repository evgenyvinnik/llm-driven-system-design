/**
 * The production ACL provider: loads namespaces and grants from PostgreSQL
 * and reloads when `acl_state.version` changes. A change is announced on a
 * Valkey channel (immediate), and the version is also polled every
 * ACL_POLL_MS, so a lost message delays a revocation by at most one poll.
 * Until the first load succeeds the node serves nothing (fail closed); if
 * PostgreSQL goes away later the node keeps its last snapshot, which can't be
 * older than the last change the API managed to write.
 * @module node/acl-pg
 */
import type { Redis } from 'ioredis'
import { pool } from '../shared/db.js'
import { keys } from '../shared/redis.js'
import { describeError, logger } from '../shared/logger.js'
import { buildSnapshot, type AclProvider, type AclSnapshot, type Grant, type NamespacePolicy } from './acl.js'

export class PgAclProvider implements AclProvider {
  private snap: AclSnapshot | null = null
  private listeners: ((s: AclSnapshot) => void)[] = []
  private loading: Promise<void> | null = null
  lastError: string | null = null

  constructor(
    private subscriber: Redis,
    private pollMs: number,
  ) {}

  current(): AclSnapshot | null {
    return this.snap
  }

  onChange(listener: (s: AclSnapshot) => void): void {
    this.listeners.push(listener)
  }

  async start(): Promise<void> {
    await this.subscriber.subscribe(keys.aclChannel).catch((err) => logger.warn({ err: describeError(err) }, 'acl subscribe failed'))
    this.subscriber.on('message', (channel) => {
      if (channel === keys.aclChannel) void this.refresh()
    })
    const timer = setInterval(() => void this.refresh(), this.pollMs)
    timer.unref()
    await this.refresh()
  }

  refresh(): Promise<void> {
    if (!this.loading) {
      this.loading = this.load().finally(() => {
        this.loading = null
      })
    }
    return this.loading
  }

  private async load(): Promise<void> {
    try {
      const v = await pool.query<{ version: string }>('SELECT version FROM acl_state WHERE id = 1')
      const version = Number(v.rows[0]?.version ?? 0)
      if (this.snap && this.snap.version === version) return
      const ns = await pool.query<{ name: string; display_name: string; max_age_seconds: number; stale_if_error_seconds: number }>(
        'SELECT name, display_name, max_age_seconds, stale_if_error_seconds FROM namespaces',
      )
      const grants = await pool.query<{ namespace: string; principal_type: 'user' | 'tenant'; principal: string }>(
        'SELECT namespace, principal_type, principal FROM namespace_grants',
      )
      const namespaces: NamespacePolicy[] = ns.rows.map((r) => ({
        name: r.name,
        displayName: r.display_name,
        maxAgeSeconds: r.max_age_seconds,
        staleIfErrorSeconds: r.stale_if_error_seconds,
      }))
      const list: Grant[] = grants.rows.map((r) => ({ namespace: r.namespace, principalType: r.principal_type, principal: r.principal }))
      this.snap = buildSnapshot(version, namespaces, list)
      this.lastError = null
      for (const l of this.listeners) l(this.snap)
      logger.info({ version, namespaces: namespaces.length, grants: list.length }, 'acl snapshot loaded')
    } catch (err) {
      this.lastError = describeError(err)
      logger.warn({ err: this.lastError }, 'acl load failed; keeping last snapshot')
    }
  }
}
