/**
 * A host's per-version state machine:
 *
 *   downloading ─▶ verified ─▶ staged ─▶ active
 *        ▲            │          │  ▲       │
 *        └─corrupt────┴──────────┘  └───────┘ another version activated
 *
 * - verified: every chunk is on disk and matched its manifest hash on arrival.
 * - staged: a full re-hash from disk passed and the payload is ready for an
 *   atomic switch. Only a staged version can become active.
 * - A version that stops being active returns to staged, so rolling back to it
 *   is a pointer switch with no download.
 * - rejected: the manifest signature failed; nothing was fetched.
 * @module domain/activation
 */

export type VersionState = 'downloading' | 'verified' | 'staged' | 'active' | 'rejected' | 'evicted'

const TRANSITIONS: Record<VersionState, VersionState[]> = {
  downloading: ['verified', 'evicted'],
  verified: ['staged', 'downloading', 'evicted'],
  staged: ['active', 'downloading', 'evicted'],
  active: ['staged'],
  rejected: ['evicted', 'downloading'],
  evicted: ['downloading', 'rejected'],
}

export class ActivationError extends Error {
  constructor(
    public code: 'INVALID_TRANSITION' | 'NOT_STAGED' | 'NOT_VERIFIED' | 'UNKNOWN_VERSION',
    message: string,
  ) {
    super(message)
  }
}

export function canTransition(from: VersionState, to: VersionState): boolean {
  return TRANSITIONS[from].includes(to)
}

export function assertTransition(from: VersionState, to: VersionState): void {
  if (!canTransition(from, to)) throw new ActivationError('INVALID_TRANSITION', `cannot go from ${from} to ${to}`)
}

/** Ordering used by the UI and by rollout gating: how far along a version is. */
export const STATE_RANK: Record<VersionState, number> = {
  rejected: -1,
  evicted: -1,
  downloading: 0,
  verified: 1,
  staged: 2,
  active: 3,
}

export function isAtLeastVerified(state: VersionState | undefined | null): boolean {
  return state !== undefined && state !== null && STATE_RANK[state] >= STATE_RANK.verified
}

/** The gate the host enforces itself, whatever the controller asks. */
export function checkActivatable(state: VersionState | undefined): void {
  if (state === undefined) throw new ActivationError('UNKNOWN_VERSION', 'version is not on this host')
  if (state === 'active') return
  if (state === 'downloading' || state === 'rejected' || state === 'evicted') {
    throw new ActivationError('NOT_VERIFIED', `version is ${state}; nothing activates before it is verified`)
  }
  if (state !== 'staged') throw new ActivationError('NOT_STAGED', 'version is verified but not staged')
}

export interface DiskVersion {
  version: string
  state: VersionState
  /** Last time it became active or was created (ms), for oldest-first eviction. */
  touchedAt: number
}

/**
 * Which versions to delete before downloading `incoming`. Never the current
 * version, never the previous one (the rollback target), never the incoming
 * one, never one a running distribution still wants. Oldest first, until at most
 * maxVersions remain.
 */
export function chooseEvictions(
  versions: DiskVersion[],
  keep: { current: string | null; previous: string | null; incoming: string; pinned?: string[] },
  maxVersions: number,
): string[] {
  const present = versions.filter((v) => v.state !== 'evicted' && v.state !== 'rejected')
  const protectedSet = new Set([keep.current, keep.previous, keep.incoming, ...(keep.pinned ?? [])].filter((v): v is string => !!v))
  const slotsUsed = present.length + (present.some((v) => v.version === keep.incoming) ? 0 : 1)
  let excess = slotsUsed - maxVersions
  if (excess <= 0) return []
  const candidates = present.filter((v) => !protectedSet.has(v.version)).sort((a, b) => a.touchedAt - b.touchedAt)
  const out: string[] = []
  for (const c of candidates) {
    if (excess <= 0) break
    out.push(c.version)
    excess--
  }
  return out
}
