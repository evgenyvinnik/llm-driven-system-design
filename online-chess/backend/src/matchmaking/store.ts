/**
 * Matchmaking queues: one per time control, stored as waiting rows in
 * match_tickets. Pairing runs in one transaction that locks the waiting tickets
 * with FOR UPDATE SKIP LOCKED, creates each game and marks both tickets matched.
 * Two sweepers (both game services) plus the gateway's pair-on-seek can run at
 * once: a locked ticket is invisible to the others, so no ticket is matched twice.
 * @module matchmaking/store
 */
import { pool, withTx } from '../shared/db.js'
import { config } from '../shared/config.js'
import { HttpError } from '../shared/errors.js'
import { newId } from '../shared/ids.js'
import { pairings } from '../shared/metrics.js'
import { createGame } from '../game/create.js'
import { findTimeControl, TIME_CONTROLS } from '../game/rules.js'
import { ensureRatingRows } from '../ratings/apply.js'
import { choosePairs, nextWidenInMs, rangeFor, type RangeParams } from './range.js'

export const rangeParams: RangeParams = {
  baseRange: config.matchmaking.baseRange,
  stepMs: config.matchmaking.stepMs,
  stepRange: config.matchmaking.stepRange,
  maxRange: config.matchmaking.maxRange,
}

export interface TicketView {
  id: string
  timeControl: string
  rating: number
  status: 'waiting' | 'matched' | 'cancelled'
  gameId: string | null
  waitedMs: number
  range: number
  minRating: number
  maxRating: number
  nextWidenInMs: number | null
  matchedRange: number | null
  createdAt: string
}

interface TicketRow {
  id: string
  user_id: string
  time_control: string
  rating: number
  status: TicketView['status']
  game_id: string | null
  matched_range: number | null
  created_at: Date
  wait_ms: number
}

function toView(r: TicketRow): TicketView {
  const waited = Math.max(0, Number(r.wait_ms))
  const range = r.status === 'matched' && r.matched_range !== null ? r.matched_range : rangeFor(waited, rangeParams)
  return {
    id: r.id,
    timeControl: r.time_control,
    rating: r.rating,
    status: r.status,
    gameId: r.game_id,
    waitedMs: Math.round(waited),
    range,
    minRating: r.rating - range,
    maxRating: r.rating + range,
    nextWidenInMs: r.status === 'waiting' ? nextWidenInMs(waited, rangeParams) : null,
    matchedRange: r.matched_range,
    createdAt: r.created_at.toISOString(),
  }
}

const TICKET_COLS = `id, user_id, time_control, rating, status, game_id, matched_range, created_at,
  extract(epoch FROM (COALESCE(matched_at, now()) - created_at)) * 1000 AS wait_ms`

export async function createSeek(userId: string, timeControlId: string): Promise<TicketView> {
  const tc = findTimeControl(timeControlId)
  if (!tc) throw new HttpError(400, 'UNKNOWN_TIME_CONTROL', `No pool for ${timeControlId}`)
  const bot = await pool.query<{ is_bot: boolean }>('SELECT is_bot FROM users WHERE id = $1', [userId])
  if (bot.rows[0]?.is_bot) throw new HttpError(400, 'BOTS_CANNOT_SEEK', 'House bots are not matched')
  await ensureRatingRows(pool, [userId], tc.category)
  try {
    await withTx(async (c) => {
      // Replacing a seek: the old ticket is cancelled in the same transaction (one waiting ticket per player).
      await c.query(`UPDATE match_tickets SET status = 'cancelled' WHERE user_id = $1 AND status = 'waiting'`, [userId])
      await c.query(
        `INSERT INTO match_tickets (id, user_id, time_control, category, rating)
         VALUES ($1, $2, $3, $4, (SELECT round(rating) FROM ratings WHERE user_id = $2 AND category = $4))`,
        [newId('t'), userId, tc.id, tc.category],
      )
      // Checked after the INSERT, not before: if a pairing transaction was matching our old ticket, the
      // UPDATE or the unique index made us wait for it, so its game is visible now. A player with a
      // matched game in progress can't seek a second one; this transaction then rolls back.
      const playing = await c.query(
        `SELECT 1 FROM games WHERE status = 'active' AND source = 'matchmaking' AND (white_id = $1 OR black_id = $1) LIMIT 1`,
        [userId],
      )
      if (playing.rowCount) throw new HttpError(409, 'ALREADY_PLAYING', 'Finish your current game before seeking another')
    })
  } catch (err) {
    // Two seeks from one player at the same instant: the partial unique index lets one through.
    if ((err as { code?: string }).code === '23505') throw new HttpError(409, 'SEEK_IN_PROGRESS', 'You already have a seek in progress')
    throw err
  }
  await pairQueue(tc.id)
  const mine = await getMine(userId)
  if (!mine) throw new HttpError(500, 'SEEK_LOST', 'Seek was not recorded')
  return mine
}

export async function cancelSeek(userId: string): Promise<boolean> {
  const r = await pool.query(`UPDATE match_tickets SET status = 'cancelled' WHERE user_id = $1 AND status = 'waiting'`, [userId])
  return (r.rowCount ?? 0) > 0
}

/** The player's waiting ticket, or one matched in the last two minutes (so the client can follow it to the game). */
export async function getMine(userId: string): Promise<TicketView | null> {
  const r = await pool.query<TicketRow>(
    `SELECT ${TICKET_COLS} FROM match_tickets
     WHERE user_id = $1 AND (status = 'waiting' OR (status = 'matched' AND matched_at > now() - interval '2 minutes'))
     ORDER BY created_at DESC LIMIT 1`,
    [userId],
  )
  return r.rows[0] ? toView(r.rows[0]) : null
}

/** Pairs what it can in one time-control queue. Returns the ids of games created. */
export async function pairQueue(timeControlId: string): Promise<string[]> {
  const tc = findTimeControl(timeControlId)
  if (!tc) return []
  return withTx(async (c) => {
    const r = await c.query<{ id: string; user_id: string; rating: number; created_ms: number; now_ms: number }>(
      `SELECT id, user_id, rating, extract(epoch FROM created_at) * 1000 AS created_ms, extract(epoch FROM now()) * 1000 AS now_ms
       FROM match_tickets WHERE status = 'waiting' AND time_control = $1
       ORDER BY created_at LIMIT 500 FOR UPDATE SKIP LOCKED`,
      [tc.id],
    )
    if (r.rows.length < 2) return []
    const nowMs = Number(r.rows[0].now_ms)
    const tickets = r.rows.map((t) => ({ id: t.id, userId: t.user_id, rating: t.rating, createdAtMs: Number(t.created_ms) }))
    const created: string[] = []
    for (const pair of choosePairs(tickets, nowMs, rangeParams)) {
      // Colours alternate on a hash of the ticket ids: deterministic, and not always the older seeker.
      const swap = (pair.a.id + pair.b.id).split('').reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) >>> 0, 7) % 2 === 1
      const [white, black] = swap ? [pair.b, pair.a] : [pair.a, pair.b]
      const gameId = await createGame(c, { whiteId: white.userId, blackId: black.userId, baseMs: tc.baseMs, incrementMs: tc.incrementMs, source: 'matchmaking' })
      const upd = await c.query(
        `UPDATE match_tickets SET status = 'matched', game_id = $3, matched_range = $4, matched_at = now()
         WHERE id IN ($1, $2) AND status = 'waiting'`,
        [pair.a.id, pair.b.id, gameId, pair.range],
      )
      // Both rows are locked by this transaction, so this can't happen; if it ever did, roll everything back.
      if (upd.rowCount !== 2) throw new Error(`pairing invariant broken for ${pair.a.id}/${pair.b.id}`)
      created.push(gameId)
      pairings.inc({ time_control: tc.id })
    }
    return created
  })
}

export async function pairAll(): Promise<string[]> {
  const out: string[] = []
  for (const tc of TIME_CONTROLS) out.push(...(await pairQueue(tc.id)))
  return out
}

export interface QueueSize {
  timeControl: string
  label: string
  category: string
  waiting: number
  oldestWaitMs: number
}

export async function queueSizes(): Promise<QueueSize[]> {
  const r = await pool.query<{ time_control: string; waiting: string; oldest_ms: number | null }>(
    `SELECT time_control, count(*) AS waiting, max(extract(epoch FROM (now() - created_at)) * 1000) AS oldest_ms
     FROM match_tickets WHERE status = 'waiting' GROUP BY time_control`,
  )
  const byTc = new Map(r.rows.map((row) => [row.time_control, row]))
  return TIME_CONTROLS.map((tc) => {
    const row = byTc.get(tc.id)
    return { timeControl: tc.id, label: tc.label, category: tc.category, waiting: Number(row?.waiting ?? 0), oldestWaitMs: Math.round(Number(row?.oldest_ms ?? 0)) }
  })
}
