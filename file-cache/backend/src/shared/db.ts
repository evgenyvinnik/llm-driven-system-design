/**
 * PostgreSQL pool. PostgreSQL holds users, namespaces, grants and the ACL
 * version: the source of truth for who may read what. It never holds cached
 * bytes or the per-node index.
 * @module shared/db
 */
import pg from 'pg'
import { config } from './config.js'
import { logger, describeError } from './logger.js'

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: 10,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30_000,
})

pool.on('error', (err) => logger.warn({ err: describeError(err) }, 'idle pg client error'))
