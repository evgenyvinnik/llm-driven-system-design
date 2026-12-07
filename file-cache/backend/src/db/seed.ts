/**
 * Seeds users, namespaces and grants, and uploads the origin dataset to MinIO
 * (skipping objects that already exist, so it is safe to re-run).
 *
 *   alice  tenant-a  reads tenant-a and shared
 *   bob    tenant-b  reads tenant-b and shared
 *   admin  ops       reads everything, manages namespaces, ACLs, chaos
 * Password for all: password123.
 * @module db/seed
 */
import bcrypt from 'bcryptjs'
import { pool } from '../shared/db.js'
import { describeError } from '../shared/logger.js'
import { ensureBucket, putWithManifest, statObject } from '../origin/blobstore.js'
import { datasetPlan, fileBytes } from './dataset.js'

const users = [
  { id: 'u_alice', username: 'alice', displayName: 'Alice Chen', tenant: 'tenant-a', role: 'member' },
  { id: 'u_bob', username: 'bob', displayName: 'Bob Okafor', tenant: 'tenant-b', role: 'member' },
  { id: 'u_admin', username: 'admin', displayName: 'Cache Admin', tenant: 'ops', role: 'admin' },
]

const namespaces = [
  { name: 'tenant-a', displayName: 'Tenant A', description: 'Model artifacts and configs for tenant A', maxAge: 30, staleIfError: 600 },
  { name: 'tenant-b', displayName: 'Tenant B', description: 'Tenant B artifacts; never served stale', maxAge: 30, staleIfError: 0 },
  { name: 'shared', displayName: 'Shared', description: 'Base weights and assets readable by both tenants', maxAge: 10, staleIfError: 120 },
]

const grants = [
  { namespace: 'tenant-a', type: 'tenant', principal: 'tenant-a' },
  { namespace: 'tenant-b', type: 'tenant', principal: 'tenant-b' },
  { namespace: 'shared', type: 'tenant', principal: 'tenant-a' },
  { namespace: 'shared', type: 'tenant', principal: 'tenant-b' },
]

async function seedDb() {
  const hash = await bcrypt.hash('password123', 10)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    for (const u of users) {
      await client.query(
        `INSERT INTO users (id, username, display_name, password_hash, tenant, role) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (id) DO UPDATE SET display_name = EXCLUDED.display_name, password_hash = EXCLUDED.password_hash, tenant = EXCLUDED.tenant, role = EXCLUDED.role`,
        [u.id, u.username, u.displayName, hash, u.tenant, u.role],
      )
    }
    for (const n of namespaces) {
      await client.query(
        `INSERT INTO namespaces (name, display_name, description, max_age_seconds, stale_if_error_seconds) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (name) DO UPDATE SET display_name = EXCLUDED.display_name, description = EXCLUDED.description,
           max_age_seconds = EXCLUDED.max_age_seconds, stale_if_error_seconds = EXCLUDED.stale_if_error_seconds, updated_at = now()`,
        [n.name, n.displayName, n.description, n.maxAge, n.staleIfError],
      )
    }
    for (const g of grants) {
      await client.query(
        `INSERT INTO namespace_grants (namespace, principal_type, principal, granted_by) VALUES ($1,$2,$3,'seed')
         ON CONFLICT (namespace, principal_type, principal) DO NOTHING`,
        [g.namespace, g.type, g.principal],
      )
    }
    await client.query('UPDATE acl_state SET version = version + 1, updated_at = now() WHERE id = 1')
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
  console.log(`seeded ${users.length} users, ${namespaces.length} namespaces, ${grants.length} grants`)
}

async function seedOrigin() {
  await ensureBucket()
  const plan = datasetPlan()
  let uploaded = 0
  let skipped = 0
  let bytes = 0
  for (const f of plan) {
    const existing = await statObject(f.key)
    if (existing && existing.size === f.size && existing.sha256 && process.env.SEED_RESET_ORIGIN !== '1') {
      skipped++
      continue
    }
    await putWithManifest(f.key, fileBytes(f.key, f.size), 1)
    uploaded++
    bytes += f.size
  }
  const total = plan.reduce((s, f) => s + f.size, 0)
  console.log(`origin dataset: ${plan.length} objects, ${(total / 1048576).toFixed(0)} MiB (${uploaded} uploaded, ${(bytes / 1048576).toFixed(0)} MiB; ${skipped} already present)`)
}

try {
  await seedDb()
  if (process.env.SEED_SKIP_ORIGIN !== '1') await seedOrigin()
} catch (err) {
  console.error('seed failed:', describeError(err))
  process.exitCode = 1
} finally {
  await pool.end()
}
