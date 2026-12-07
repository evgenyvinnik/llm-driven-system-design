/**
 * The event log: every process appends what happened (a rejected manifest, a
 * corrupt chunk caught, a peer banned, a host lost, a wave halted) and the UI
 * timelines read it back. Appends are best effort: an event that can't be
 * written is logged, never allowed to fail the action it describes.
 * @module shared/events
 */
import { pool } from './db.js'
import { logger } from './logger.js'

export interface EventRefs {
  distributionId?: string | null
  rolloutId?: string | null
  hostId?: string | null
}

export async function recordEvent(kind: string, source: string, refs: EventRefs = {}, detail: Record<string, unknown> = {}): Promise<void> {
  try {
    await pool.query('INSERT INTO events (kind, source, distribution_id, rollout_id, host_id, detail) VALUES ($1, $2, $3, $4, $5, $6)', [
      kind,
      source,
      refs.distributionId ?? null,
      refs.rolloutId ?? null,
      refs.hostId ?? null,
      JSON.stringify(detail),
    ])
  } catch (err) {
    logger.warn({ err: (err as Error).message, kind }, 'event not recorded')
  }
}
