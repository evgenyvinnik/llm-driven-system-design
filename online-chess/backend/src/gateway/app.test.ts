import bcrypt from 'bcryptjs'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessions = new Map<string, string>()
const fakeRedis = {
  get: vi.fn(async (k: string) => sessions.get(k) ?? null),
  set: vi.fn(async (k: string, v: string) => (sessions.set(k, v), 'OK')),
  del: vi.fn(async () => 1),
  incr: vi.fn(async () => 1),
  expire: vi.fn(async () => 1),
  mget: vi.fn(async (...ks: string[]) => ks.map(() => null)),
  pipeline: () => ({ hgetall: () => undefined, exec: async () => [] }),
}
vi.mock('../shared/redis.js', () => ({
  redis: () => fakeRedis,
  publisher: () => fakeRedis,
  keys: { session: (id: string) => `s:${id}`, loginAttempts: (u: string) => `l:${u}`, spectators: (g: string) => `sp:${g}`, lease: (g: string) => `lease:${g}` },
  channels: { control: 'control', game: (g: string) => `game:${g}` },
}))
const query = vi.fn()
vi.mock('../shared/db.js', () => ({ pool: { query: (...a: unknown[]) => query(...a) }, withTx: vi.fn() }))

const { createGatewayApp } = await import('./app.js')
const app = createGatewayApp({ claim: vi.fn(), send: vi.fn() } as never)

const T0 = Date.now() - 20_000
const gameRow = {
  id: 'g1', white_id: 'u_alice', black_id: 'u_bob', white_username: 'alice', black_username: 'bob', white_display: 'Alice', black_display: 'Bob',
  white_is_bot: false, black_is_bot: false, time_control: '3+2', base_ms: 180000, increment_ms: 2000, category: 'blitz', rated: true, source: 'seed',
  status: 'active', result: null, end_reason: null, initial_fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', fen: 'x b - - 0 1', ply: 2,
  version: 2, white_ms: 180000, black_ms: 180000, clock_at: new Date(), abort_deadline: null, draw_offer: null, spectator_delay_ms: 15000,
  writer_instance: 'gs-a', writer_token: '1', white_rating: 1500, black_rating: 1500, white_rating_diff: null, black_rating_diff: null,
  created_at: new Date(T0), ended_at: null,
}
const move = (ply: number, ts: number) => ({ ply, uci: 'e2e4', san: 'e4', fen_after: `f${ply} w - - 0 1`, client_move_id: `m${ply}`, think_ms: 1, lag_credit_ms: 0, charged_ms: 0, white_ms: 180000, black_ms: 180000, server_ts: new Date(ts) })

function as(user: { id: string; username: string; isAdmin?: boolean }) {
  sessions.set(`s:${user.id}`, JSON.stringify({ displayName: user.username, isAdmin: false, ...user }))
  return `chess_session=${user.id}`
}

beforeEach(() => query.mockReset())

describe('gateway REST', () => {
  it('health is public; the API needs a session', async () => {
    expect((await request(app).get('/health')).status).toBe(200)
    expect((await request(app).get('/api/v1/games/live')).status).toBe(401)
  })

  it('admin endpoints refuse non-admins', async () => {
    const res = await request(app).get('/api/v1/admin/overview').set('Cookie', as({ id: 'u_carol', username: 'carol' }))
    expect(res.status).toBe(403)
  })

  it('sign-in checks the bcrypt hash and never accepts a bot account', async () => {
    const hash = await bcrypt.hash('password123', 4)
    query.mockResolvedValueOnce({ rows: [{ id: 'u_alice', username: 'alice', display_name: 'Alice', password_hash: hash, is_admin: false, is_bot: false }] })
    const bad = await request(app).post('/api/v1/auth/login').send({ username: 'alice', password: 'nope' })
    expect(bad.status).toBe(401)
    query.mockResolvedValueOnce({ rows: [{ id: 'u_alice', username: 'alice', display_name: 'Alice', password_hash: hash, is_admin: false, is_bot: false }] })
    const ok = await request(app).post('/api/v1/auth/login').send({ username: 'alice', password: 'password123' })
    expect(ok.status).toBe(200)
    expect(ok.headers['set-cookie'][0]).toMatch(/chess_session=.*HttpOnly/)
    query.mockResolvedValueOnce({ rows: [{ id: 'u_bot', username: 'greedy-bot', display_name: 'Bot', password_hash: hash, is_admin: false, is_bot: true }] })
    expect((await request(app).post('/api/v1/auth/login').send({ username: 'greedy-bot', password: 'password123' })).status).toBe(401)
  })

  it('a live game over REST is delayed for a spectator but not for a player', async () => {
    const moves = [move(1, T0 + 1_000), move(2, Date.now() - 2_000)]
    query.mockResolvedValueOnce({ rows: [gameRow] }).mockResolvedValueOnce({ rows: moves })
    const watcher = await request(app).get('/api/v1/games/g1').set('Cookie', as({ id: 'u_carol', username: 'carol' }))
    expect(watcher.body.delayed).toBe(true)
    expect(watcher.body.moves.map((m: { ply: number }) => m.ply)).toEqual([1])
    query.mockResolvedValueOnce({ rows: [gameRow] }).mockResolvedValueOnce({ rows: moves })
    const player = await request(app).get('/api/v1/games/g1').set('Cookie', as({ id: 'u_alice', username: 'alice' }))
    expect(player.body.delayed).toBe(false)
    expect(player.body.moves).toHaveLength(2)
    expect(player.body.game).toMatchObject({ id: 'g1', white: { username: 'alice' }, writerInstance: 'gs-a' })
  })
})
