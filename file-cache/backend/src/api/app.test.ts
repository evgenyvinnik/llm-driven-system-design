import { beforeAll, describe, expect, it, vi } from 'vitest'
import bcrypt from 'bcryptjs'

const users: Record<string, unknown> = {}
vi.mock('../shared/db.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM users WHERE username')) return { rows: users[params[0] as string] ? [users[params[0] as string]] : [] }
      if (sql.includes('SELECT n.name FROM namespaces')) return { rows: params[2] === 'admin' ? [{ name: 'shared' }, { name: 'tenant-a' }, { name: 'tenant-b' }] : [{ name: 'shared' }, { name: 'tenant-a' }] }
      return { rows: [] }
    }),
  },
}))

import request from 'supertest'
import { createApiApp } from './app.js'
import { RingRouter } from './services/router.js'

function fakeRedis() {
  const store = new Map<string, string>()
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    set: vi.fn(async (k: string, v: string) => {
      store.set(k, v)
      return 'OK'
    }),
    del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
    publish: vi.fn(async () => 1),
  }
}

let app: ReturnType<typeof createApiApp>
beforeAll(() => {
  const hash = bcrypt.hashSync('password123', 4)
  users.alice = { id: 'u_alice', username: 'alice', display_name: 'Alice', password_hash: hash, tenant: 'tenant-a', role: 'member' }
  app = createApiApp(fakeRedis() as never, new RingRouter(null))
})

async function login(username: string) {
  const agent = request.agent(app)
  await agent.post('/api/v1/auth/login').send({ username, password: 'password123' }).expect(200)
  return agent
}

describe('API', () => {
  it('health answers without a session', async () => {
    const res = await request(app).get('/health')
    expect(res.status).toBe(200)
    expect(res.body.service).toBe('api')
  })

  it('rejects a wrong password and unauthenticated reads', async () => {
    await request(app).post('/api/v1/auth/login').send({ username: 'alice', password: 'nope' }).expect(401)
    await request(app).get('/api/v1/files/tenant-a/x.bin').expect(401)
    await request(app).get('/api/v1/dashboard').expect(401)
  })

  it('signs in with a session cookie and returns readable namespaces', async () => {
    const agent = await login('alice')
    const me = await agent.get('/api/v1/auth/me').expect(200)
    expect(me.body.user).toMatchObject({ username: 'alice', tenant: 'tenant-a', role: 'member', namespaces: ['shared', 'tenant-a'] })
    expect(me.body.user.password_hash).toBeUndefined()
  })

  it('keeps admin routes for admins', async () => {
    const agent = await login('alice')
    await agent.post('/api/v1/admin/chaos').send({ disarmAll: true }).expect(403)
    await agent.delete('/api/v1/admin/namespaces/shared/grants/1').expect(403)
    await agent.post('/api/v1/admin/entries/node-1/abc/evict').expect(403)
  })

  it('answers 503 on the data path when no cache node is in the ring', async () => {
    const agent = await login('alice')
    const res = await agent.get('/api/v1/files/tenant-a/x.bin')
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('NO_NODES')
  })

  it('runs the policy simulator', async () => {
    const agent = await login('alice')
    const res = await agent.post('/api/v1/sim/run').send({ requests: 5000, capacityMb: 128 }).expect(200)
    expect(res.body.results.map((r: { policy: string }) => r.policy)).toEqual(['lru', 'slru', 'tinylfu', 'tinylfu-av'])
  })
})
