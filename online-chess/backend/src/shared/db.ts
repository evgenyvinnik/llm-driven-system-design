/**
 * PostgreSQL pool. PostgreSQL is the source of truth: the move log, clocks as of
 * each move, the writer fencing token, match tickets and ratings.
 * @module shared/db
 */
import pg from 'pg'
import { config } from './config.js'
import { logger } from './logger.js'

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  max: Number(process.env.PG_POOL_MAX || 10),
  connectionTimeoutMillis: 5_000,
})

pool.on('error', (err) => logger.error({ err }, 'idle PostgreSQL client error'))

export type Queryable = Pick<pg.PoolClient, 'query'>

/** Runs fn inside BEGIN/COMMIT, rolling back on any throw. */
export async function withTx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw err
  } finally {
    client.release()
  }
}
