/**
 * Against real PostgreSQL and Valkey (the docker-compose stack). Skipped unless
 * INTEGRATION=1; uses DATABASE_URL / REDIS_URL and cleans up its own rows.
 *   INTEGRATION=1 DATABASE_URL=... REDIS_URL=... npx vitest run src/integration.test.ts
 */
import { afterAll, describe, expect, it } from 'vitest'

const enabled = process.env.INTEGRATION === '1'

// The describe body touches the database while collecting, so a disabled run must not enter it at all.
if (!enabled) describe.skip('integration: PostgreSQL + Valkey (set INTEGRATION=1)', () => it('needs the running stack', () => undefined))
else describe('integration: PostgreSQL + Valkey', async () => {
  const { pool } = await import('./shared/db.js')
  const { redis, closeRedis } = await import('./shared/redis.js')
  const { pairQueue, createSeek } = await import('./matchmaking/store.js')
  const { createGame } = await import('./game/create.js')
  const { claimGame, persistChange, FencedError } = await import('./game-service/repo.js')
  const { applyRatings } = await import('./ratings/apply.js')
  const { ValkeyLeaseStore } = await import('./game-service/lease.js')
  const run = `it${Date.now().toString(36)}`
  const users = Array.from({ length: 20 }, (_, i) => `${run}-u${i}`)

  await pool.query(
    `INSERT INTO users (id, username, display_name, password_hash) SELECT u, u, u, 'x' FROM unnest($1::text[]) AS u`,
    [users],
  )

  afterAll(async () => {
    await pool.query(`DELETE FROM match_tickets WHERE user_id = ANY($1::text[])`, [users])
    await pool.query(`DELETE FROM games WHERE white_id = ANY($1::text[]) OR black_id = ANY($1::text[])`, [users])
    await pool.query(`DELETE FROM users WHERE id = ANY($1::text[])`, [users])
    await closeRedis()
    await pool.end()
  })

  it('concurrent pairing sweeps never match a ticket twice', async () => {
    await pool.query(
      `INSERT INTO match_tickets (id, user_id, time_control, category, rating) SELECT 't-' || u, u, '5+3', 'blitz', 1500 FROM unnest($1::text[]) AS u`,
      [users],
    )
    // Six sweeps at once here, plus any running game services' own sweepers: all race for the same tickets.
    await Promise.all(Array.from({ length: 6 }, () => pairQueue('5+3')))
    const ids = await pool.query<{ game_id: string }>(`SELECT DISTINCT game_id FROM match_tickets WHERE user_id = ANY($1::text[]) AND game_id IS NOT NULL`, [users])
    expect(ids.rows).toHaveLength(10)
    const g = await pool.query<{ white_id: string; black_id: string }>(`SELECT white_id, black_id FROM games WHERE id = ANY($1::text[])`, [ids.rows.map((r) => r.game_id)])
    const seated = g.rows.flatMap((r) => [r.white_id, r.black_id])
    expect(new Set(seated).size).toBe(20)
    const t = await pool.query(`SELECT count(*)::int AS n FROM match_tickets WHERE user_id = ANY($1::text[]) AND status = 'matched'`, [users])
    expect(t.rows[0].n).toBe(20)
  })

  it('a player seeking twice at once, while pairing runs, ends up in at most one game', async () => {
    const seekers = users.slice(0, 10)
    await pool.query(`UPDATE match_tickets SET status = 'cancelled' WHERE user_id = ANY($1::text[]) AND status = 'waiting'`, [seekers])
    await pool.query(`UPDATE games SET status = 'aborted', end_reason = 'aborted' WHERE status = 'active' AND (white_id = ANY($1::text[]) OR black_id = ANY($1::text[]))`, [seekers])
    const results = await Promise.allSettled([...seekers, ...seekers].map((u) => createSeek(u, '1+0')).concat(Array.from({ length: 4 }, () => pairQueue('1+0') as never)))
    const errors = results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason.code)
    expect(errors.every((code) => code === 'ALREADY_PLAYING' || code === 'SEEK_IN_PROGRESS')).toBe(true)
    await pairQueue('1+0')
    const g = await pool.query<{ u: string; n: number }>(
      `SELECT u, count(*)::int AS n FROM games, unnest(ARRAY[white_id, black_id]) AS u
       WHERE status = 'active' AND source = 'matchmaking' AND u = ANY($1::text[]) GROUP BY u`,
      [seekers],
    )
    expect(g.rows.every((r) => r.n === 1)).toBe(true)
    expect(g.rows.length).toBe(10)
  })

  it('a stale writer is fenced; ratings apply exactly once', async () => {
    const gameId = await createGame(pool, { whiteId: users[0], blackId: users[1], baseMs: 180_000, incrementMs: 2_000, source: 'admin' })
    const first = await claimGame(gameId, 'gs-old', async () => null)
    const second = await claimGame(gameId, 'gs-new', async () => null)
    expect(second!.token).toBe(first!.token + 1)
    const change = { fen: 'x', ply: 0, whiteMs: 1, blackMs: 1, drawOffer: null, abortDeadlineWall: null, nowWall: Date.now() }
    await expect(persistChange(gameId, first!.token, second!.row.version, change)).rejects.toBeInstanceOf(FencedError)
    const end = { status: 'finished' as const, result: '1-0' as const, reason: 'resignation' as const }
    // An abort-window game can't be rated; make it rated, then finish it through the new writer.
    await pool.query('UPDATE games SET rated = TRUE WHERE id = $1', [gameId])
    const out = await persistChange(gameId, second!.token, second!.row.version, { ...change, fen: second!.row.fen, end })
    expect(out.ratingDiffs!.white).toBeGreaterThan(0)
    expect((await applyRatings(pool, gameId)).applied).toBe(false)
    const h = await pool.query(`SELECT count(*)::int AS n FROM rating_history WHERE game_id = $1`, [gameId])
    expect(h.rows[0].n).toBe(2)
    // The finished game can't be finished again by anyone.
    await expect(persistChange(gameId, second!.token, second!.row.version + 1, { ...change, end })).rejects.toBeInstanceOf(FencedError)
  })

  it('Valkey leases: NX acquire, holder-only renew and release', async () => {
    const leases = new ValkeyLeaseStore(redis())
    const g = `${run}-lease`
    expect(await leases.acquire(g, 'gs-a|1', 500)).toBe(true)
    expect(await leases.acquire(g, 'gs-b|1', 500)).toBe(false)
    expect(await leases.renewMany([{ gameId: g, holder: 'gs-b|1' }, { gameId: g, holder: 'gs-a|1' }], 500)).toEqual([false, true])
    await new Promise((r) => setTimeout(r, 650))
    expect(await leases.acquire(g, 'gs-b|1', 500)).toBe(true)
    expect(await leases.release(g, 'gs-a|1')).toBe(false)
    expect(await leases.release(g, 'gs-b|1')).toBe(true)
  })
})
