/** Wire types, mirroring the backend DTOs (backend/src/gateway/snapshot.ts, game/types.ts). */

export type Color = 'white' | 'black'
export type GameStatus = 'active' | 'finished' | 'aborted'
export type GameResult = '1-0' | '0-1' | '1/2-1/2'

export interface User {
  id: string
  username: string
  displayName: string
  isAdmin: boolean
}

export interface ClockView {
  whiteMs: number
  blackMs: number
  running: Color | null
}

export interface Player {
  id: string
  username: string
  displayName: string
  rating: number | null
  ratingDiff: number | null
  isBot: boolean
}

export interface Game {
  id: string
  white: Player
  black: Player
  timeControl: string
  baseMs: number
  incrementMs: number
  category: string
  rated: boolean
  source: string
  status: GameStatus
  result: GameResult | null
  endReason: string | null
  initialFen: string
  fen: string
  ply: number
  version: number
  drawOffer: Color | null
  spectatorDelayMs: number
  writerInstance: string | null
  writerToken: number
  clock: ClockView
  abortDeadline: string | null
  createdAt: string
  endedAt: string | null
  asOf: string | null
}

export interface Move {
  ply: number
  uci: string
  san: string
  fen: string
  color: Color
  moveId: string
  thinkMs: number
  lagCreditMs: number
  chargedMs: number
  whiteMs: number
  blackMs: number
  serverTs: string
}

export interface GameSummary {
  id: string
  white: Player
  black: Player
  timeControl: string
  category: string
  rated: boolean
  source: string
  status: GameStatus
  result: GameResult | null
  endReason: string | null
  ply?: number
  createdAt: string
  endedAt: string | null
  writerInstance: string | null
  spectatorDelayMs: number
  spectators?: number
}

export interface TimeControl {
  id: string
  baseMs: number
  incrementMs: number
  category: string
  label: string
}

export interface Ticket {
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

export interface RangeParams {
  baseRange: number
  stepMs: number
  stepRange: number
  maxRange: number
}

export interface QueueSize {
  timeControl: string
  label: string
  category: string
  waiting: number
  oldestWaitMs: number
}

export interface Profile {
  user: { id: string; username: string; displayName: string; isBot: boolean; createdAt: string }
  ratings: { category: string; rating: number; rd: number; gamesPlayed: number }[]
  history: { gameId: string; category: string; before: number; after: number; at: string }[]
  record: { wins: number; losses: number; draws: number }
}

export interface AdminOverview {
  instances: { id: string; url: string; live: boolean; lastRenewalMs: number | null; gamesOwned: number }[]
  games: { id: string; white: string; black: string; ply: number; timeControl: string; source: string; token: number; leaseHolder: string | null; lastWriter: string | null }[]
  failovers: { id: number; gameId: string; to: string; from: string | null; token: number; ply: number; outageCreditMs: number; at: string }[]
  writerEventTotals: Record<string, number>
  queues: QueueSize[]
  gateways: { name: string; live: boolean; sockets: number }[]
  config: { leaseMs: number; renewMs: number; lagCapMs: number; abortMs: number }
}

/** Messages from the gateway. */
export type ServerMessage =
  | { type: 'hello'; gateway: string; user: { id: string; username: string }; lagCapMs: number }
  | { type: 'ping'; t: number; rttMs: number | null }
  | { type: 'sync'; role: 'play' | 'watch'; gameId: string; sincePly: number; game: Game; moves: Move[]; delayMs?: number }
  | {
      type: 'event'
      gameId: string
      version: number
      kind: 'move' | 'draw_offer' | 'draw_declined' | 'end' | 'writer'
      serverTs: number
      fen: string
      ply: number
      drawOffer: Color | null
      clock: ClockView
      move?: Omit<Move, 'serverTs'>
      by?: Color
      end?: { status: GameStatus; result: GameResult | null; reason: string; ratingDiffs?: { white: number; black: number } | null }
      writer?: string
      outageCreditMs?: number
    }
  | { type: 'spectate'; gameId: string; ply: number; fen: string; move?: Move; end?: { status: GameStatus; result: GameResult | null; reason: string }; clock: ClockView }
  | { type: 'ack'; gameId: string; action: string; moveId?: string; status: string; reason?: string; writer?: string; lagMs?: number; lagCreditMs?: number }
  | { type: 'spectators'; gameId: string; count: number }
  | { type: 'resync'; reason: string }
  | { type: 'error'; gameId?: string; code: string; message: string }
