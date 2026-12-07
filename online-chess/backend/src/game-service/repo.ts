/**
 * The writer's persistence. Every write is fenced: it includes the writer's token
 * and the version it expects, and touches nothing if either has moved on.
 * @module game-service/repo
 */
import type pg from 'pg'
import { withTx } from '../shared/db.js'
import { elapsedBeforeOutage } from '../game/clock.js'
import { replay } from '../game/rules.js'
import { colorOf } from '../game/rules.js'
import { applyRatings } from '../ratings/apply.js'
import type { AppliedMove, Color, EndInfo, EndReason, GameResult, GameStatus } from '../game/types.js'

export class FencedError extends Error {
  constructor(gameId: string) {
    super(`write to ${gameId} refused: another writer holds a newer token`)
  }
}

export interface GameRow {
  id: string
  white_id: string
  black_id: string
  base_ms: number
  increment_ms: number
  status: GameStatus
  result: GameResult | null
  end_reason: EndReason | null
  initial_fen: string
  fen: string
  ply: number
  version: number
  white_ms: number
  black_ms: number
  clock_at: Date
  abort_deadline: Date | null
  abort_ms: number
  draw_offer: Color | null
  writer_token: string
  writer_instance: string | null
  bot_think_ms: number | null
  source: string
}

export interface MoveRow {
  ply: number
  uci: string
  client_move_id: string
  by_user_id: string
  fen_after: string
}

export interface Claim {
  row: GameRow
  moves: MoveRow[]
  token: number
  reason: 'acquire' | 'takeover' | null
  previousInstance: string | null
  outageCreditMs: number
  /** Wall-clock ms at which the claimed clocks are valid. */
  clockAtMs: number
}

/**
 * Claims a game for this writer: bumps the fencing token, rebuilds from the move
 * log, and checkpoints the clock. The side to move is charged for the time the old
 * writer was demonstrably alive after the last move, and not for the outage.
 */
export async function claimGame(
  gameId: string,
  instanceId: string,
  lastRenewalOf: (instance: string | null) => Promise<number | null>,
): Promise<Claim | null> {
  return withTx(async (c) => {
    const found = await c.query<GameRow>('SELECT * FROM games WHERE id = $1 FOR UPDATE', [gameId])
    if (found.rowCount === 0) return null
    const row = found.rows[0]
    const token = Number(row.writer_token) + 1
    const moves = (
      await c.query<MoveRow>('SELECT ply, uci, client_move_id, by_user_id, fen_after FROM moves WHERE game_id = $1 ORDER BY ply', [gameId])
    ).rows
    if (moves.length !== row.ply) throw new Error(`move log of ${gameId} has ${moves.length} moves, game says ${row.ply}`)

    const nowMs = Date.now()
    let outageCreditMs = 0
    let reason: Claim['reason'] = null
    let clockAtMs = row.clock_at.getTime()
    if (row.status === 'active') {
      reason = row.writer_instance ? 'takeover' : 'acquire'
      if (row.ply >= 2) {
        const chess = replay(row.initial_fen, moves.map((m) => m.uci))
        const mover = colorOf(chess.turn())
        const renewal = row.writer_instance ? await lastRenewalOf(row.writer_instance) : null
        const elapsed = elapsedBeforeOutage(clockAtMs, nowMs, renewal)
        outageCreditMs = Math.max(0, nowMs - clockAtMs - elapsed)
        if (mover === 'white') row.white_ms = Math.max(0, Math.round(row.white_ms - elapsed))
        else row.black_ms = Math.max(0, Math.round(row.black_ms - elapsed))
        clockAtMs = nowMs
      }
      row.version += 1
    }
    await c.query(
      `UPDATE games SET writer_token = $2, writer_instance = $3, white_ms = $4, black_ms = $5, clock_at = $6, version = $7
       WHERE id = $1`,
      [gameId, token, instanceId, row.white_ms, row.black_ms, new Date(clockAtMs), row.version],
    )
    if (reason) {
      await c.query(
        `INSERT INTO writer_events (game_id, instance_id, previous_instance, token, reason, ply, outage_credit_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [gameId, instanceId, row.writer_instance, token, reason, row.ply, outageCreditMs],
      )
    }
    const previousInstance = row.writer_instance
    row.writer_token = String(token)
    row.writer_instance = instanceId
    return { row, moves, token, reason, previousInstance, outageCreditMs, clockAtMs }
  })
}

export interface Change {
  fen: string
  ply: number
  whiteMs: number
  blackMs: number
  drawOffer: Color | null
  abortDeadlineWall: number | null
  move?: AppliedMove
  end?: EndInfo
  nowWall: number
  clientTs?: number
}

export interface PersistOutcome {
  ratingDiffs: { white: number; black: number } | null
}

/** One fenced transaction: the game row, the move (if any), the end and the ratings. */
export async function persistChange(gameId: string, token: number, prevVersion: number, ch: Change): Promise<PersistOutcome> {
  return withTx(async (c) => {
    const now = new Date(ch.nowWall)
    const upd = await c.query(
      `UPDATE games SET fen = $4, ply = $5, version = version + 1, white_ms = $6, black_ms = $7, clock_at = $8,
         draw_offer = $9, abort_deadline = $10,
         status = COALESCE($11, status), result = COALESCE($12, result), end_reason = COALESCE($13, end_reason),
         ended_at = CASE WHEN $11::text IS NULL THEN ended_at ELSE $8 END
       WHERE id = $1 AND writer_token = $2 AND version = $3 AND status = 'active'`,
      [
        gameId,
        token,
        prevVersion,
        ch.fen,
        ch.ply,
        ch.whiteMs,
        ch.blackMs,
        now,
        ch.drawOffer,
        ch.abortDeadlineWall === null ? null : new Date(ch.abortDeadlineWall),
        ch.end?.status ?? null,
        ch.end?.result ?? null,
        ch.end?.reason ?? null,
      ],
    )
    if (upd.rowCount === 0) throw new FencedError(gameId)
    if (ch.move) await insertMove(c, gameId, token, ch.move, now, ch.clientTs)
    let ratingDiffs: PersistOutcome['ratingDiffs'] = null
    if (ch.end?.status === 'finished') ratingDiffs = (await applyRatings(c, gameId)).diffs
    return { ratingDiffs }
  })
}

async function insertMove(c: pg.PoolClient, gameId: string, token: number, m: AppliedMove, now: Date, clientTs?: number) {
  await c.query(
    `INSERT INTO moves (game_id, ply, uci, san, fen_after, by_user_id, client_move_id, think_ms, lag_credit_ms, charged_ms,
       white_ms, black_ms, client_ts, server_ts, writer_token)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      gameId,
      m.ply,
      m.uci,
      m.san,
      m.fen,
      m.byUserId,
      m.moveId,
      m.thinkMs,
      m.lagCreditMs,
      m.chargedMs,
      m.whiteMs,
      m.blackMs,
      clientTs && Number.isFinite(clientTs) ? new Date(clientTs) : null,
      now,
      token,
    ],
  )
}

export async function botUserIds(c: pg.Pool | pg.PoolClient, ids: string[]): Promise<Set<string>> {
  const r = await c.query<{ id: string }>('SELECT id FROM users WHERE is_bot AND id = ANY($1::text[])', [ids])
  return new Set(r.rows.map((x) => x.id))
}
