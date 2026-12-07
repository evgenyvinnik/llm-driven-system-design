/**
 * Environment configuration shared by every process (API routers, origin
 * proxy, cache nodes, seed, load generator). Every value has a local default
 * so `npm run dev` works against the docker-compose stack with no .env file,
 * and every port can be moved so several projects can run side by side.
 * @module shared/config
 */
import path from 'node:path'

export function int(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

export function float(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

const apiPort = int('PORT', 3000)
const originPort = int('ORIGIN_PORT', 3100)
const nodePort = int('NODE_PORT', 3101)
const nodeId = process.env.NODE_ID || 'node-1'

export type PolicyName = 'lru' | 'slru' | 'tinylfu' | 'tinylfu-av'

function policyName(raw: string | undefined): PolicyName {
  return raw === 'lru' || raw === 'slru' || raw === 'tinylfu-av' ? raw : 'tinylfu'
}

export const config = {
  databaseUrl: process.env.DATABASE_URL || 'postgresql://filecache:filecache_password@localhost:5432/file_cache',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  /** Every Valkey key this project writes starts with this. */
  keyPrefix: process.env.KEY_PREFIX || 'fc:',

  minio: {
    endPoint: (process.env.MINIO_ENDPOINT || 'localhost').split(':')[0],
    port: int('MINIO_PORT', Number((process.env.MINIO_ENDPOINT || '').split(':')[1]) || 9000),
    useSSL: process.env.MINIO_USE_SSL === 'true',
    accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
    secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
    bucket: process.env.MINIO_BUCKET || 'file-cache-origin',
    timeoutMs: int('MINIO_TIMEOUT_MS', 20_000),
  },

  apiPort,
  apiUrl: process.env.API_URL || `http://localhost:${apiPort}`,

  origin: {
    port: originPort,
    url: process.env.ORIGIN_URL || `http://localhost:${originPort}`,
    /** Injected time to first byte, per request. Production origins: 50-500 ms. */
    latencyMs: int('ORIGIN_LATENCY_MS', 120),
    /** Injected per-stream bandwidth cap (bytes per second); 0 = unlimited. */
    bandwidthBps: int('ORIGIN_BANDWIDTH_BPS', 24 * 1024 * 1024),
  },

  node: {
    id: nodeId,
    port: nodePort,
    url: process.env.NODE_URL || `http://localhost:${nodePort}`,
    /** All node data lives under CACHE_DIR/<node id>. Relative paths resolve against the process cwd. */
    dataDir: path.resolve(process.env.CACHE_DIR || '.cache-data', nodeId),
    budgetBytes: int('CACHE_BUDGET_MB', 512) * 1024 * 1024,
    highWatermark: float('HIGH_WATERMARK', 0.9),
    lowWatermark: float('LOW_WATERMARK', 0.8),
    policy: policyName(process.env.CACHE_POLICY),
    /** Concurrent origin downloads per node; further fills queue (stampede protection). */
    originConcurrency: int('ORIGIN_CONCURRENCY', 16),
    /** Time to first byte from the origin before a fill or revalidation fails. */
    originTimeoutMs: int('ORIGIN_TIMEOUT_MS', 5000),
    /** No bytes from the origin for this long fails a fill in progress. */
    originIdleMs: int('ORIGIN_IDLE_MS', 15_000),
    /** How often the node re-reads the ACL version from PostgreSQL (the revocation bound when pub/sub is lost). */
    aclPollMs: int('ACL_POLL_MS', 1000),
    heartbeatMs: int('NODE_HEARTBEAT_MS', 1000),
    /** A node whose heartbeat is older than this leaves the ring. */
    heartbeatTtlMs: int('NODE_HEARTBEAT_TTL_MS', 3000),
    /** A file larger than this fraction of the budget is never admitted (it streams through, then is deleted). */
    maxObjectFraction: float('MAX_OBJECT_FRACTION', 0.5),
  },

  router: {
    /** Virtual nodes per cache node on the hash ring. */
    vnodes: int('RING_VNODES', 128),
    /** A node that refused a connection is skipped by this router for this long. */
    suspectMs: int('NODE_SUSPECT_MS', 3000),
    membershipRefreshMs: int('MEMBERSHIP_REFRESH_MS', 1000),
    /** Bounded-load factor (1 + epsilon). 0 disables bounded load (strict owner routing). */
    boundedLoadEpsilon: float('RING_BOUNDED_LOAD_EPSILON', 0),
  },

  /** Shared secret the router uses to sign the identity it forwards to a node. */
  identitySecret: process.env.FC_IDENTITY_SECRET || 'dev-identity-secret-change-me',
  identityTtlSeconds: int('FC_IDENTITY_TTL_SECONDS', 60),
  /** Bearer token for node and origin admin endpoints (stats, entries, chaos). */
  internalToken: process.env.FC_INTERNAL_TOKEN || 'dev-internal-token',

  sessionCookie: 'fc_session',
  sessionTtlSeconds: int('SESSION_TTL_SECONDS', 7 * 24 * 60 * 60),
}

export type Config = typeof config
