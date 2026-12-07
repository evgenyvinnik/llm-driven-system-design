/**
 * Control-plane access to the fleet, shared by the API and the controller:
 * host addresses from the registry, direct calls to a host's admin and
 * activation endpoints, health probes, and the tracker's published snapshots.
 * @module control/fleet
 */
import type { Probe } from '../domain/rollout.js'
import { getRedis, keys } from '../shared/cache.js'
import { config, hostUrl } from '../shared/config.js'
import { pool } from '../shared/db.js'
import { fleetJson } from '../shared/http.js'
import type { FleetView, LiveView } from '../tracker/views.js'

export interface RegistryHost {
  id: string
  rack: string
  url: string
  status: string
  currentVersion: string | null
  previousVersion: string | null
}

export async function registry(): Promise<RegistryHost[]> {
  const { rows } = await pool.query<{ id: string; rack: string; url: string | null; status: string; current_version: string | null; previous_version: string | null }>(
    'SELECT id, rack, url, status, current_version, previous_version FROM hosts ORDER BY id',
  )
  return rows.map((r) => ({ id: r.id, rack: r.rack, url: r.url ?? hostUrl(r.id), status: r.status, currentVersion: r.current_version, previousVersion: r.previous_version }))
}

export async function hostCall<T>(host: { url: string }, path: string, body?: unknown, timeoutMs = 5000): Promise<T> {
  return fleetJson<T>(`${host.url}${path}`, { body, method: body === undefined ? 'GET' : 'POST', timeoutMs })
}

export async function probe(host: { url: string }): Promise<Probe> {
  try {
    const h = await fleetJson<{ available: boolean; healthy: boolean; version: string | null; errorRate: number }>(`${host.url}/health`, {
      timeoutMs: config.controller.healthTimeoutMs,
    })
    return { reachable: true, available: h.available, healthy: h.healthy, version: h.version, errorRate: h.errorRate }
  } catch {
    return { reachable: false, available: false, healthy: false, version: null }
  }
}

export async function readLive(distributionId: string): Promise<LiveView | null> {
  const raw = await getRedis().get(keys.live(distributionId))
  return raw ? (JSON.parse(raw) as LiveView) : null
}

export async function readFleet(): Promise<FleetView | null> {
  const raw = await getRedis().get(keys.fleet)
  return raw ? (JSON.parse(raw) as FleetView) : null
}

export async function supervisor<T>(path: string, body?: unknown): Promise<T> {
  return fleetJson<T>(`${config.supervisorUrl}${path}`, { body, method: body === undefined ? 'GET' : 'POST', timeoutMs: 10_000 })
}

export async function origin<T>(path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  return fleetJson<T>(`${config.originUrl}${path}`, { body, method: body === undefined ? 'GET' : 'POST', timeoutMs })
}

export async function originState(): Promise<{ rateMiBps: number; outage: string; errorRate: number }> {
  const raw = await getRedis().get(`${config.keyPrefix}origin:state`)
  return raw ? JSON.parse(raw) : { rateMiBps: config.net.originMiBps, outage: 'ok', errorRate: 0 }
}
