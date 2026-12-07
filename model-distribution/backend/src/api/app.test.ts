import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, string>()
vi.mock('../shared/cache.js', () => ({
  keys: { session: (id: string) => `s:${id}`, rate: (b: string) => `r:${b}`, live: (id: string) => `l:${id}`, liveLatest: 'l:latest', fleet: 'fleet', linkRate: 'lr' },
  getRedis: () => ({
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => store.set(k, v),
    del: async (k: string) => store.delete(k),
    incr: async () => 1,
    expire: async () => 1,
    ping: async () => 'PONG',
  }),
  getLinkRateBps: async () => 6 * 1024 * 1024,
  closeRedis: async () => undefined,
}))
const query = vi.fn()
vi.mock('../shared/db.js', () => ({ pool: { query: (...args: unknown[]) => query(...args) }, withTransaction: vi.fn() }))

const { createApp } = await import('./app.js')
const app = createApp()

function as(role: 'release_engineer' | 'viewer' | 'admin') {
  const sid = `sid-${role}`
  store.set(`s:${sid}`, JSON.stringify({ id: `u_${role}`, username: role, displayName: role, role }))
  return `md_session=${sid}`
}

beforeEach(() => {
  query.mockReset()
  query.mockResolvedValue({ rows: [], rowCount: 0 })
})

describe('api access', () => {
  it('requires a session', async () => {
    const res = await request(app).get('/api/v1/releases')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('UNAUTHENTICATED')
  })

  it('a viewer can read but every action is refused', async () => {
    const bob = as('viewer')
    expect((await request(app).get('/api/v1/releases').set('Cookie', bob)).status).toBe(200)
    for (const [path, body] of [
      ['/api/v1/releases', { version: 'v9' }],
      ['/api/v1/distributions', { version: 'v9' }],
      ['/api/v1/rollouts', { version: 'v9' }],
      ['/api/v1/experiments', { name: 'x', kind: 'strategy' }],
      ['/api/v1/chaos/tracker/restart', {}],
      ['/api/v1/hosts/h01/cap', { mibps: 1 }],
    ] as const) {
      const res = await request(app).post(path).set('Cookie', bob).send(body)
      expect(res.status, path).toBe(403)
    }
    expect(query).not.toHaveBeenCalledWith(expect.stringMatching(/^\s*INSERT/), expect.anything())
  })

  it('only an admin may send a forged manifest', async () => {
    const res = await request(app).post('/api/v1/distributions').set('Cookie', as('release_engineer')).send({ version: 'v9', tamperManifest: true })
    expect(res.status).toBe(403)
  })

  it('validates input before doing anything', async () => {
    const alice = as('release_engineer')
    const bad = await request(app).post('/api/v1/releases').set('Cookie', alice).send({ version: 'no spaces allowed', sizeMiB: 4 })
    expect(bad.status).toBe(422)
    const chunk = await request(app).post('/api/v1/releases').set('Cookie', alice).send({ version: 'v9', chunkKiB: 300 })
    expect(chunk.status).toBe(422)
    const promote = await request(app).post('/api/v1/rollouts/roll_x/promote').set('Cookie', alice).send({})
    expect(promote.status).toBe(422)
  })
})

describe('estimator', () => {
  it('defaults to the production example', async () => {
    const res = await request(app).get('/api/v1/estimator').set('Cookie', as('viewer'))
    expect(res.status).toBe(200)
    expect(res.body.bounds.originOnlySeconds).toBe(400_000)
    expect(res.body.bounds.singleCopySeconds).toBe(400)
  })

  it('computes bounds for given parameters', async () => {
    const MiB = 1024 * 1024
    const res = await request(app)
      .get('/api/v1/estimator')
      .query({ fileBytes: 64 * MiB, hosts: 16, originBps: 4 * MiB, hostDownBps: 4 * MiB, hostUpBps: 4 * MiB, rackLinkBps: 6 * MiB })
      .set('Cookie', as('viewer'))
    expect(res.body.bounds).toMatchObject({ originOnlySeconds: 256, peerLowerBoundSeconds: 16, binding: 'singleCopy' })
  })
})
