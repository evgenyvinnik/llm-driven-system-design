/**
 * Environment configuration shared by every process (gateways, game services,
 * scripts). Every value has a local default so the stack runs against the
 * docker-compose services with no .env file.
 *
 * Timings that only matter for failover (lease length, renewal) are compressed
 * locally so a killed writer can be watched in a demo; production values are
 * noted next to each knob. Clock rules (lag cap, abort window) use their real values.
 * @module shared/config
 */

function int(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

const port = int('PORT', 3000)

export const config = {
  databaseUrl: process.env.DATABASE_URL || 'postgresql://chess:chess_password@localhost:5432/online_chess',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  /** Every Valkey key and channel this project uses starts with this. */
  keyPrefix: process.env.KEY_PREFIX || 'chess:',

  port,
  /** Gateways: a readable name shown in the UI (gw-a, gw-b). */
  gatewayName: process.env.GATEWAY_NAME || `gw-${port}`,
  /** Game services: readable name; the instance id adds the pid so a restart is a new writer. */
  instanceName: process.env.INSTANCE_NAME || `gs-${port}`,
  /** How other processes reach this game service. */
  selfUrl: process.env.SELF_URL || `http://localhost:${port}`,
  /** Shared secret on gateway → game-service calls. Production: mTLS inside the cluster. */
  internalToken: process.env.INTERNAL_TOKEN || 'dev-internal-token',

  sessionCookie: 'chess_session',
  sessionTtlSeconds: int('SESSION_TTL_SECONDS', 7 * 24 * 60 * 60),

  lease: {
    /** A writer that stops renewing loses its games after this. Production: 5-10 s. */
    ttlMs: int('LEASE_MS', 3_000),
    /** Renewal interval; also the instance heartbeat used for the failover clock credit. */
    renewMs: int('LEASE_RENEW_MS', 1_000),
    /** How often each game service looks for active games with no writer. */
    sweepMs: int('ORPHAN_SWEEP_MS', 1_000),
    /** A finished game stays loaded this long to answer retried commands, then the lease is released. */
    lingerMs: int('FINISHED_LINGER_MS', 20_000),
  },

  clock: {
    /** Most lag compensation a single move can receive. See architecture.md, "Clocks". */
    lagCapMs: int('LAG_CAP_MS', 300),
    /** A game whose first move on either side isn't made in this window is aborted. */
    abortMs: int('ABORT_MS', 30_000),
  },

  spectators: {
    /** Default broadcast delay for spectators. Production: 15 s for rated games, longer for events. */
    delayMs: int('SPECTATOR_DELAY_MS', 15_000),
    /** How often gateways publish their local spectator counts. */
    countIntervalMs: int('SPECTATOR_COUNT_MS', 2_000),
  },

  matchmaking: {
    sweepMs: int('MATCH_SWEEP_MS', 1_000),
    baseRange: int('MATCH_BASE_RANGE', 100),
    /** The range widens by `stepRange` every `stepMs` of waiting. Production: every 10 s. */
    stepMs: int('MATCH_STEP_MS', 5_000),
    stepRange: int('MATCH_STEP_RANGE', 50),
    maxRange: int('MATCH_MAX_RANGE', 600),
  },

  gateway: {
    pingMs: int('PING_MS', 2_000),
    /** How long a gateway keeps retrying a command while a game moves between writers. */
    routeDeadlineMs: int('ROUTE_DEADLINE_MS', 12_000),
    commandTimeoutMs: int('COMMAND_TIMEOUT_MS', 2_500),
  },

  bots: {
    /** House bots wait this long before moving, so a person can follow the game. */
    thinkMs: int('BOT_THINK_MS', 700),
    /** Bot-versus-bot exhibition games move slower, so spectators see the delay. */
    exhibitionThinkMs: int('EXHIBITION_THINK_MS', 4_000),
  },

  chaosEnabled: process.env.CHAOS_ENABLED !== 'false',
}

export type Config = typeof config
