/**
 * Seeds users, house bots, a rating history built from real (bot-generated) games,
 * one finished game for every way a game can end, a live game mid-play, a bot
 * exhibition for spectators, and a waiting seek. Every move goes through chess.js
 * and every rating through the real Glicko-2 step, so the data is consistent.
 *
 * Destructive: truncates the project's tables first. Writers holding leases on the
 * old rows are fenced on their next write and drop them.
 * @module db/seed
 */
import bcrypt from 'bcryptjs'
import { Chess } from 'chess.js'
import { pool, withTx, type Queryable } from '../shared/db.js'
import { chooseMove, seededRng, toUci } from '../game/bot-policy.js'
import { createGame } from '../game/create.js'
import { positionOutcome, START_FEN, timeoutOutcome, colorOf } from '../game/rules.js'
import type { EndInfo } from '../game/types.js'
import { applyRatings } from '../ratings/apply.js'

const PASSWORD = 'password123'

const USERS = [
  { id: 'u_alice', username: 'alice', display: 'Alice', admin: false, bot: false },
  { id: 'u_bob', username: 'bob', display: 'Bob', admin: false, bot: false },
  { id: 'u_carol', username: 'carol', display: 'Carol', admin: false, bot: false },
  { id: 'u_admin', username: 'admin', display: 'Admin', admin: true, bot: false },
  { id: 'u_greedy', username: 'greedy-bot', display: 'Greedy Bot', admin: false, bot: true },
  { id: 'u_random', username: 'random-bot', display: 'Random Bot', admin: false, bot: true },
  { id: 'u_wander', username: 'wander-bot', display: 'Wander Bot', admin: false, bot: true },
]

const DAY = 24 * 3600_000

interface SeedGame {
  id?: string
  white: string
  black: string
  baseMs: number
  incMs: number
  sans: string[]
  initialFen?: string
  rated?: boolean
  /** When the position doesn't end the game by itself. */
  end?: EndInfo | 'flag'
  endedAt: Date
}

/** Plays the moves, invents plausible server-measured clocks, inserts the game, the moves and the ratings. */
async function insertFinished(db: Queryable, g: SeedGame, rng: () => number): Promise<string> {
  const chess = new Chess(g.initialFen ?? START_FEN)
  const thinks = g.sans.map(() => Math.round(800 + rng() * Math.min(g.baseMs / 25, 20_000)))
  const total = thinks.reduce((a, b) => a + b, 0) + 5_000
  const createdAt = new Date(g.endedAt.getTime() - total)
  const id = await createGame(db, {
    id: g.id,
    whiteId: g.white,
    blackId: g.black,
    baseMs: g.baseMs,
    incrementMs: g.incMs,
    rated: g.rated ?? true,
    initialFen: g.initialFen,
    source: 'seed',
    createdAt,
    spectatorDelayMs: 15_000,
  })
  const clocks = { white: g.baseMs, black: g.baseMs }
  let at = createdAt.getTime() + 2_000
  for (let i = 0; i < g.sans.length; i++) {
    const mover = colorOf(chess.turn())
    const m = chess.move(g.sans[i])
    const ply = i + 1
    const think = thinks[i]
    at += think
    if (ply > 2) clocks[mover] = Math.max(1_000, clocks[mover] - think + g.incMs)
    await db.query(
      `INSERT INTO moves (game_id, ply, uci, san, fen_after, by_user_id, client_move_id, think_ms, lag_credit_ms, charged_ms,
         white_ms, black_ms, server_ts, writer_token)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 1)`,
      [id, ply, toUci(m), m.san, chess.fen(), mover === 'white' ? g.white : g.black, `seed-${id}-${ply}`, think, Math.round(rng() * 60), ply > 2 ? think : 0, clocks.white, clocks.black, new Date(at)],
    )
  }
  let end: EndInfo | null = positionOutcome(chess)
  if (!end && g.end === 'flag') {
    const flagged = colorOf(chess.turn())
    clocks[flagged] = 0
    end = timeoutOutcome(chess, flagged)
  } else if (!end && g.end && g.end !== 'flag') end = g.end
  if (!end) throw new Error(`seed game ${id} has no ending`)
  await db.query(
    `UPDATE games SET status = $2, result = $3, end_reason = $4, fen = $5, ply = $6, version = $6 + 1,
       white_ms = $7, black_ms = $8, clock_at = $9, ended_at = $9, abort_deadline = NULL, writer_token = 1
     WHERE id = $1`,
    [id, end.status, end.result, end.reason, chess.fen(), g.sans.length, clocks.white, clocks.black, g.endedAt],
  )
  if (end.status === 'finished') await applyRatings(db, id)
  return id
}

/** A bot-generated game between two seeded players, for the rating history and the archive. */
function generatedSans(rng: () => number, maxPlies: number): { sans: string[]; ended: boolean } {
  const chess = new Chess()
  const sans: string[] = []
  while (sans.length < maxPlies) {
    // White plays greedily more often in odd games, so results vary.
    const style = rng() < 0.55 ? 'greedy' : 'random'
    const uci = chooseMove(chess, style, rng)
    if (!uci) break
    sans.push(chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san)
    if (positionOutcome(chess)) return { sans, ended: true }
  }
  return { sans, ended: false }
}

async function seed() {
  const hash = await bcrypt.hash(PASSWORD, 10)
  const rng = seededRng(20261205)
  await withTx(async (db) => {
    await db.query('TRUNCATE writer_events, rating_history, match_tickets, moves, games, ratings, users CASCADE')
    for (const u of USERS) {
      await db.query('INSERT INTO users (id, username, display_name, password_hash, is_admin, is_bot, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        u.id,
        u.username,
        u.display,
        hash,
        u.admin,
        u.bot,
        new Date(Date.now() - 40 * DAY),
      ])
    }
    // Starting ratings differ a little so the history charts aren't three identical lines.
    for (const [user, cat, rating] of [
      ['u_alice', 'blitz', 1540],
      ['u_bob', 'blitz', 1490],
      ['u_carol', 'blitz', 1610],
      ['u_alice', 'rapid', 1580],
      ['u_bob', 'rapid', 1520],
      ['u_carol', 'rapid', 1650],
    ] as const) {
      await db.query(`INSERT INTO ratings (user_id, category, rating, rd) VALUES ($1, $2, $3, 220)`, [user, cat, rating])
    }

    // History: 30 generated games over the last 25 days.
    const players = ['u_alice', 'u_bob', 'u_carol']
    for (let i = 0; i < 30; i++) {
      const a = players[i % 3]
      const b = players[(i + 1 + Math.floor(rng() * 2)) % 3]
      if (a === b) continue
      const [white, black] = rng() < 0.5 ? [a, b] : [b, a]
      const rapid = i % 3 === 0
      const { sans, ended } = generatedSans(rng, 60 + Math.floor(rng() * 60))
      const r = rng()
      const end: EndInfo | 'flag' | undefined = ended
        ? undefined
        : r < 0.5
          ? { status: 'finished', result: sans.length % 2 === 0 ? '0-1' : '1-0', reason: 'resignation' } // the side to move resigns
          : r < 0.75
            ? 'flag'
            : { status: 'finished', result: '1/2-1/2', reason: 'agreement' }
      await insertFinished(db, { white, black, baseMs: rapid ? 600_000 : 180_000, incMs: rapid ? 5_000 : 2_000, sans, end, endedAt: new Date(Date.now() - (25 - i * 0.75) * DAY) }, rng)
    }

    // One finished game per ending, most recent, with fixed ids for the archive and screenshots.
    const recent = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3600_000)
    const showcase: SeedGame[] = [
      { id: 'g_seed_mate', white: 'u_alice', black: 'u_bob', baseMs: 180_000, incMs: 2_000, sans: ['e4', 'e5', 'Bc4', 'Nc6', 'Qh5', 'Nf6', 'Qxf7#'], endedAt: recent(1) },
      {
        id: 'g_seed_resign',
        white: 'u_alice',
        black: 'u_carol',
        baseMs: 600_000,
        incMs: 5_000,
        sans: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7', 'Re1', 'b5', 'Bb3', 'd6', 'c3', 'O-O', 'h3', 'Na5', 'Bc2', 'c5', 'd4', 'Qc7'],
        end: { status: 'finished', result: '1-0', reason: 'resignation' },
        endedAt: recent(2),
      },
      {
        id: 'g_seed_agreement',
        white: 'u_bob',
        black: 'u_alice',
        baseMs: 180_000,
        incMs: 2_000,
        sans: ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6', 'Bg5', 'Be7', 'e3', 'O-O', 'Nf3', 'h6', 'Bh4', 'b6'],
        end: { status: 'finished', result: '1/2-1/2', reason: 'agreement' },
        endedAt: recent(3),
      },
      {
        id: 'g_seed_stalemate',
        white: 'u_carol',
        black: 'u_alice',
        baseMs: 180_000,
        incMs: 2_000,
        sans: ['e3', 'a5', 'Qh5', 'Ra6', 'Qxa5', 'h5', 'h4', 'Rah6', 'Qxc7', 'f6', 'Qxd7+', 'Kf7', 'Qxb7', 'Qd3', 'Qxb8', 'Qh7', 'Qxc8', 'Kg6', 'Qe6'],
        endedAt: recent(4),
      },
      { id: 'g_seed_threefold', white: 'u_bob', black: 'u_carol', baseMs: 180_000, incMs: 2_000, sans: ['Nf3', 'Nf6', 'Ng1', 'Ng8', 'Nf3', 'Nf6', 'Ng1', 'Ng8'], endedAt: recent(5) },
      {
        id: 'g_seed_flag',
        white: 'u_carol',
        black: 'u_bob',
        baseMs: 60_000,
        incMs: 0,
        sans: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6', 'Be2', 'e5', 'Nb3', 'Be7'],
        end: 'flag',
        endedAt: recent(6),
      },
      // White runs out of time, but Black has only a knight: a draw, not a loss.
      { id: 'g_seed_flag_draw', white: 'u_alice', black: 'u_bob', baseMs: 60_000, incMs: 0, initialFen: '8/8/3k4/8/8/2n5/8/R3K3 w - - 0 60', rated: false, sans: ['Ra6+', 'Kc5', 'Ra5+', 'Kb4'], end: 'flag', endedAt: recent(7) },
      { id: 'g_seed_fifty', white: 'u_carol', black: 'u_alice', baseMs: 180_000, incMs: 2_000, initialFen: '4k3/8/8/8/8/8/R7/4K3 w - - 99 70', rated: false, sans: ['Rb2'], endedAt: recent(8) },
      { id: 'g_seed_insufficient', white: 'u_bob', black: 'u_carol', baseMs: 180_000, incMs: 2_000, initialFen: '8/8/4k3/3p4/8/2N5/8/4K3 w - - 0 50', rated: false, sans: ['Nxd5'], endedAt: recent(9) },
      { id: 'g_seed_abort', white: 'u_bob', black: 'u_alice', baseMs: 180_000, incMs: 2_000, sans: [], end: { status: 'aborted', result: null, reason: 'aborted' }, rated: true, endedAt: recent(10) },
    ]
    for (const g of showcase) await insertFinished(db, g, rng)

    // Live: Alice vs Bob, mid-game, Alice to move. A writer claims it on start and runs the clock.
    const live = await createGame(db, { id: 'g_demo_live', whiteId: 'u_alice', blackId: 'u_bob', baseMs: 1_800_000, incrementMs: 0, source: 'seed', spectatorDelayMs: 15_000 })
    const chess = new Chess()
    const liveSans = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+']
    const clocks = { white: 1_800_000, black: 1_800_000 }
    const start = Date.now() - 140_000
    let at = start
    for (let i = 0; i < liveSans.length; i++) {
      const mover = colorOf(chess.turn())
      const m = chess.move(liveSans[i])
      const think = 4_000 + Math.round(rng() * 14_000)
      at += think
      if (i >= 2) clocks[mover] -= think
      await db.query(
        `INSERT INTO moves (game_id, ply, uci, san, fen_after, by_user_id, client_move_id, think_ms, charged_ms, white_ms, black_ms, server_ts, writer_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0)`,
        [live, i + 1, toUci(m), m.san, chess.fen(), mover === 'white' ? 'u_alice' : 'u_bob', `seed-live-${i + 1}`, think, i >= 2 ? think : 0, clocks.white, clocks.black, new Date(at)],
      )
    }
    await db.query(`UPDATE games SET fen = $2, ply = $3, version = $3, white_ms = $4, black_ms = $5, clock_at = now(), abort_deadline = NULL, created_at = $6 WHERE id = $1`, [
      live,
      chess.fen(),
      liveSans.length,
      clocks.white,
      clocks.black,
      new Date(start),
    ])

    // Exhibition: two house bots, slow moves, 15 s spectator delay. The writer plays both sides.
    await createGame(db, { id: 'g_demo_exhibition', whiteId: 'u_random', blackId: 'u_wander', baseMs: 1_800_000, incrementMs: 0, rated: false, source: 'exhibition', spectatorDelayMs: 15_000, botThinkMs: 4_000, abortMs: 600_000 })

    // Carol has been waiting in the 10+5 pool for a while: her range has widened.
    await db.query(
      `INSERT INTO match_tickets (id, user_id, time_control, category, rating, created_at)
       VALUES ('t_demo_carol', 'u_carol', '10+5', 'rapid', (SELECT round(rating) FROM ratings WHERE user_id = 'u_carol' AND category = 'rapid'), now() - interval '25 seconds')`,
    )
  })
  const counts = await pool.query<{ games: string; moves: string }>(`SELECT (SELECT count(*) FROM games) AS games, (SELECT count(*) FROM moves) AS moves`)
  console.log(`Seeded ${USERS.length} users, ${counts.rows[0].games} games, ${counts.rows[0].moves} moves (password: ${PASSWORD})`)
  await pool.end()
}

seed().catch(async (err) => {
  console.error('Seed failed:', err)
  await pool.end().catch(() => undefined)
  process.exit(1)
})
