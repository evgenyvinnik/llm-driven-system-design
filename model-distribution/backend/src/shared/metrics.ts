/**
 * Prometheus metrics. Each process exposes its own registry on /metrics, so a
 * host's counters describe that host and the tracker's describe the swarm.
 * @module shared/metrics
 */
import type { NextFunction, Request, Response } from 'express'
import client from 'prom-client'

export const registry = new client.Registry()
client.collectDefaultMetrics({ register: registry })

export const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
})

export const chunkTransfers = new client.Counter({
  name: 'md_chunk_transfers_total',
  help: 'Chunk fetches by source class (origin, same_rack, cross_rack) and outcome (ok, corrupt, error)',
  labelNames: ['source', 'outcome'],
  registers: [registry],
})

export const bytesTransferred = new client.Counter({
  name: 'md_bytes_total',
  help: 'Distribution bytes by direction (down, up) and source class',
  labelNames: ['direction', 'source'],
  registers: [registry],
})

export const manifestVerifications = new client.Counter({
  name: 'md_manifest_verifications_total',
  help: 'Manifest signature checks by result (ok, bad_signature, unknown_key, malformed, root_hash_mismatch)',
  labelNames: ['result'],
  registers: [registry],
})

export const assignSeconds = new client.Histogram({
  name: 'md_tracker_assign_seconds',
  help: 'Time the tracker spends choosing chunks and sources for one request',
  labelNames: ['strategy'],
  buckets: [0.0001, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05],
  registers: [registry],
})

export const peerStrikes = new client.Counter({
  name: 'md_peer_strikes_total',
  help: 'Corrupt-chunk strikes recorded against a source',
  labelNames: ['banned'],
  registers: [registry],
})

export const rolloutActions = new client.Counter({
  name: 'md_rollout_actions_total',
  help: 'Rollout controller actions (stage, activate, rollback, halt, promote, complete)',
  labelNames: ['action'],
  registers: [registry],
})

export const originEgress = new client.Counter({
  name: 'md_origin_egress_bytes_total',
  help: 'Bytes the origin served',
  registers: [registry],
})

const ROUTE_NORMALIZER = /\/[0-9a-f]{8}-[0-9a-f-]{27,}|\/\d+/g

export function httpMetrics(req: Request, res: Response, next: NextFunction): void {
  const stop = httpDuration.startTimer()
  res.on('finish', () => {
    stop({ method: req.method, route: req.path.replace(ROUTE_NORMALIZER, '/:id'), status: String(res.statusCode) })
  })
  next()
}

export async function metricsHandler(_req: Request, res: Response): Promise<void> {
  res.set('Content-Type', registry.contentType)
  res.end(await registry.metrics())
}
