/**
 * Environment configuration shared by every process (api, controller,
 * supervisor, tracker, origin, hosts). Every value has a local default so the
 * stack runs against docker-compose with no .env file.
 *
 * Bandwidth is in MiB/s here and bytes/s everywhere else. The defaults are the
 * production shape scaled down: origin link = one host NIC, a distribution cap
 * of half the NIC, and rack uplinks oversubscribed about 2.7:1. See the README's
 * "How the run is scaled" for the arithmetic.
 * @module shared/config
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function int(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : fallback
}

function num(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const parsed = Number.parseFloat(raw)
  return Number.isFinite(parsed) ? parsed : fallback
}

const backendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const apiPort = int('PORT', 3000)
const trackerPort = int('TRACKER_PORT', 3100)
const originPort = int('ORIGIN_PORT', 3101)
const controllerPort = int('CONTROLLER_PORT', 3102)
const supervisorPort = int('SUPERVISOR_PORT', 3103)

export const MiB = 1024 * 1024

export const config = {
  backendRoot,
  databaseUrl: process.env.DATABASE_URL || 'postgresql://modeldist:modeldist_password@localhost:5432/model_distribution',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  /** Every Valkey key this project writes starts with this. */
  keyPrefix: process.env.KEY_PREFIX || 'md:',

  apiPort,
  trackerPort,
  originPort,
  controllerPort,
  supervisorPort,
  /** Host i listens on HOST_BASE_PORT + i - 1. */
  hostBasePort: int('HOST_BASE_PORT', 3110),
  hostCount: Math.min(20, Math.max(2, int('HOST_COUNT', 16))),
  rackCount: Math.min(8, Math.max(1, int('RACK_COUNT', 4))),

  trackerUrl: process.env.TRACKER_URL || `http://localhost:${trackerPort}`,
  originUrl: process.env.ORIGIN_URL || `http://localhost:${originPort}`,
  controllerUrl: process.env.CONTROLLER_URL || `http://localhost:${controllerPort}`,
  supervisorUrl: process.env.SUPERVISOR_URL || `http://localhost:${supervisorPort}`,

  /** Chunk data, host state and fleet logs. Everything the fleet writes lives under here. */
  dataDir: process.env.DATA_DIR || resolve(backendRoot, '.data'),
  /** `tsx` (default) or `dist` (run compiled JS, leaner processes). */
  fleetRuntime: process.env.FLEET_RUNTIME === 'dist' ? 'dist' : 'tsx',

  instanceId: process.env.INSTANCE_ID || `${process.env.SERVICE_NAME || 'svc'}-${process.pid}`,
  sessionCookie: 'md_session',
  sessionTtlSeconds: int('SESSION_TTL_SECONDS', 7 * 24 * 60 * 60),
  /** Shared secret on every data-plane call (tracker, origin, hosts). Production uses mTLS. */
  fleetToken: process.env.FLEET_TOKEN || 'local-fleet-token',

  signing: {
    /** 32-byte Ed25519 seed, hex. Only the origin (release service) reads it. */
    seedHex: process.env.RELEASE_SIGNING_SEED || '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    keyId: process.env.RELEASE_KEY_ID || 'release-dev-1',
    /** Hosts pin this (base64 raw key). Empty means "derive from the dev seed" (local only). */
    publicKey: process.env.RELEASE_PUBLIC_KEY || '',
  },

  net: {
    originMiBps: num('ORIGIN_MIBPS', 4),
    hostCapMiBps: num('HOST_CAP_MIBPS', 4),
    hostNicMiBps: num('HOST_NIC_MIBPS', 8),
    rackLinkMiBps: num('RACK_LINK_MIBPS', 6),
    servingMiBps: num('SERVING_MIBPS', 3),
  },

  release: {
    defaultSizeMiB: int('RELEASE_SIZE_MIB', 64),
    defaultChunkKiB: int('RELEASE_CHUNK_KIB', 512),
    experimentSizeMiB: int('EXPERIMENT_SIZE_MIB', 16),
    experimentChunkKiB: int('EXPERIMENT_CHUNK_KIB', 256),
    /** Release payloads the origin keeps on disk. */
    originKeep: int('ORIGIN_KEEP_RELEASES', 5),
  },

  host: {
    parallel: int('HOST_PARALLEL', 3),
    heartbeatMs: int('HEARTBEAT_MS', 1000),
    /** Current, previous (rollback target) and one incoming. */
    maxVersions: int('HOST_MAX_VERSIONS', 3),
    restartMs: int('ACTIVATION_RESTART_MS', 1500),
    fetchTimeoutMs: int('FETCH_TIMEOUT_MS', 30_000),
    healthErrorRate: num('HEALTH_MAX_ERROR_RATE', 0.05),
  },

  tracker: {
    hostTimeoutMs: int('HOST_TIMEOUT_MS', 4000),
    banStrikes: int('BAN_STRIKES', 3),
    snapshotMs: int('SNAPSHOT_MS', 1000),
    maxUploadsPerPeer: int('MAX_UPLOADS_PER_PEER', 4),
    originConcurrency: int('ORIGIN_CONCURRENCY', 6),
    assignmentTtlMs: int('ASSIGNMENT_TTL_MS', 20_000),
    treeFanout: int('TREE_FANOUT', 2),
  },

  controller: {
    tickMs: int('CONTROLLER_TICK_MS', 500),
    healthTimeoutMs: int('HEALTH_TIMEOUT_MS', 1500),
    distributionTimeoutS: int('DISTRIBUTION_TIMEOUT_S', 600),
  },
}

export function hostIds(count = config.hostCount): string[] {
  return Array.from({ length: count }, (_, i) => `h${String(i + 1).padStart(2, '0')}`)
}

/** Contiguous racks: 16 hosts over 4 racks puts h01-h04 in r1. */
export function rackOf(hostId: string, count = config.hostCount, racks = config.rackCount): string {
  const index = Number.parseInt(hostId.slice(1), 10) - 1
  const perRack = Math.ceil(count / racks)
  return `r${Math.floor(index / perRack) + 1}`
}

export function hostPort(hostId: string): number {
  return config.hostBasePort + Number.parseInt(hostId.slice(1), 10) - 1
}

export function hostUrl(hostId: string): string {
  return `http://localhost:${hostPort(hostId)}`
}
