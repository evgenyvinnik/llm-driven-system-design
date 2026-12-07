/**
 * Applies init.sql (idempotent).
 * @module db/migrate
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { pool } from '../shared/db.js'
import { describeError } from '../shared/logger.js'

const sql = readFileSync(fileURLToPath(new URL('./init.sql', import.meta.url)), 'utf8')
try {
  await pool.query(sql)
  console.log('migrated: init.sql applied')
} catch (err) {
  console.error('migration failed:', describeError(err))
  process.exitCode = 1
} finally {
  await pool.end()
}
