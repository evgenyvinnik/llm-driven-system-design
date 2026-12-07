/**
 * Seeds the people and the fleet registry. Releases, distributions, experiments
 * and rollouts are made by the running system (`npm run demo`), because their
 * chunks have to exist on real host disks.
 *
 *   alice  release engineer   creates releases, distributes, rolls out, runs chaos
 *   bob    viewer             sees everything, can't act
 *   admin  admin              everything, plus the forged-manifest test hook
 * Password for all: password123
 */
import bcrypt from 'bcryptjs'
import { config, hostIds, rackOf } from '../shared/config.js'
import { pool } from '../shared/db.js'

const USERS = [
  { id: 'u_alice', username: 'alice', displayName: 'Alice Moreno', role: 'release_engineer' },
  { id: 'u_bob', username: 'bob', displayName: 'Bob Lindqvist', role: 'viewer' },
  { id: 'u_admin', username: 'admin', displayName: 'Admin', role: 'admin' },
]

async function seed(): Promise<void> {
  const hash = await bcrypt.hash('password123', 10)
  for (const u of USERS) {
    await pool.query(
      `INSERT INTO users (id, username, display_name, role, password_hash) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (username) DO UPDATE SET display_name = EXCLUDED.display_name, role = EXCLUDED.role, password_hash = EXCLUDED.password_hash`,
      [u.id, u.username, u.displayName, u.role, hash],
    )
  }
  const ids = hostIds()
  for (const id of ids) {
    await pool.query(`INSERT INTO hosts (id, rack) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET rack = EXCLUDED.rack`, [id, rackOf(id)])
  }
  // A smaller HOST_COUNT than last time: retire the extra hosts from the registry.
  await pool.query('DELETE FROM hosts WHERE NOT (id = ANY($1::text[]))', [ids])
  console.log(`Seeded ${USERS.length} users and ${ids.length} hosts in ${config.rackCount} racks`)
}

try {
  await seed()
} catch (err) {
  console.error('Seed failed:', err)
  process.exitCode = 1
} finally {
  await pool.end()
}
