export type Role = 'member' | 'admin'

export interface User {
  userId: string
  username: string
  displayName: string
  tenant: string
  role: Role
  namespaces: string[]
}

export type CacheStatus = 'HIT' | 'MISS' | 'COALESCED' | 'REVALIDATED' | 'STALE' | 'DENIED' | 'ERROR'

export interface FillSummary {
  id: string
  node?: string
  key: string
  ns: string
  path: string
  size: number
  bytesWritten: number
  verifiedBytes: number
  state: 'running' | 'committed' | 'failed'
  admitted: boolean
  readers: number
  coalesced: number
  startedAt: number
  finishedAt: number | null
  error: string | null
  failReason: string | null
  verifiedBy: 'blocks' | 'whole-file' | 'size-only'
}

export interface NodeStats {
  node: { id: string; policy: string; ready: boolean; startedAt: number; budgetBytes: number; highBytes: number; lowBytes: number }
  disk: { usedBytes: number; residentBytes: number; fillingBytes: number; pendingFreeBytes: number; transientBytes: number; entries: number; evictingEntries: number; pinnedEntries: number; pinnedBytes: number }
  ratios: { servedRequests: number; servedBytes: number; requestHitRatio: number; byteHitRatio: number }
  requests: Record<CacheStatus, number>
  origin: { bodyFetches: number; bytes: number; revalidations: number; errors: number; activeDownloads: number; queuedDownloads: number; concurrencyLimit: number }
  fills: { inFlight: FillSummary[]; committed: number; failed: Record<string, number>; coalescedWaiters: number }
  evictions: Record<string, number>
  admission: { rejected: number; rejectedBytes: number }
  stale: { served: number; refused: number }
  activeReaders: number
  acl: { version: number; loadedAt: number } | null
  recovery: { tempFilesRemoved: number; orphanFilesRemoved: number; missingDropped: number; evictedFreed: number; at: number }
}

export interface NodeRow {
  id: string
  url: string
  alive: boolean
  reachable: boolean
  error: string | null
  share: number
  inRing: boolean
  stats: NodeStats | null
}

export interface Totals {
  requests: Record<CacheStatus, number>
  bytes: Record<CacheStatus, number>
  servedRequests: number
  servedBytes: number
  requestHitRatio: number
  byteHitRatio: number
  originBytes: number
  originFetches: number
  originBytesSaved: number
  revalidations: number
  coalescedWaiters: number
  fillsCommitted: number
  fillsFailed: Record<string, number>
  inFlight: FillSummary[]
  recentFills: FillSummary[]
  evictions: Record<string, number>
  admissionRejected: number
  staleRefused: number
  revokedStreams: number
  disk: { usedBytes: number; budgetBytes: number; pendingFreeBytes: number; transientBytes: number }
}

export interface ChaosSwitch {
  name: string
  remaining: number
  pathFilter: string | null
  fired: number
  description: string
}

export interface OriginRequest {
  ts: number
  method: string
  path: string
  status: number
  bytes: number
  chaos: string | null
  durationMs: number
}

export interface OriginInfo {
  reachable: boolean
  error: string | null
  chaos: { latencyMs: number; bandwidthBps: number; switches: ChaosSwitch[] } | null
  stats: { since: number; requests: number; bodyFetches: number; notModified: number; bytesSent: number; injected: Record<string, number>; recent: OriginRequest[] } | null
}

export interface RingInfo {
  nodes: { id: string; url: string; alive: boolean; suspect: boolean; inRing: boolean; inFlight: number; lastSeen: number }[]
  shares: Record<string, number>
  events: { ts: number; type: string; node: string }[]
  routed: number
  failovers: number
  vnodes: number
}

export interface Dashboard {
  generatedAt: number
  totals: Totals
  nodes: NodeRow[]
  origin: OriginInfo
  ring: RingInfo
}

export interface CacheEntry {
  id: string
  node: string
  key: string
  ns: string
  path: string
  etag: string
  sha256: string
  size: number
  state: 'filling' | 'complete' | 'evicting' | 'transient' | 'failed'
  admitted: boolean
  pinned: boolean
  superseded: boolean
  refCount: number
  hits: number
  createdAt: number
  lastAccess: number
  validatedAt: number
  evictReason: string | null
  segment: string | null
  frequency: number
  fill: { bytesWritten: number; verifiedBytes: number; readers: number; coalesced: number } | null
}

export interface AccessRecord {
  ts: number
  node: string
  user: string
  tenant: string
  ns: string
  path: string
  key: string | null
  status: number
  cache: CacheStatus
  admission: 'admitted' | 'bypass' | null
  bytes: number
  size: number | null
  range: string | null
  durationMs: number
  aborted: boolean
  staleSeconds: number | null
  policy: string | null
  detail: string | null
}

export interface Grant {
  id: number
  principalType: 'user' | 'tenant'
  principal: string
  grantedBy: string | null
  createdAt: string
}

export interface Namespace {
  name: string
  displayName: string
  description: string
  maxAgeSeconds: number
  staleIfErrorSeconds: number
  updatedAt: string
  grants: Grant[]
}

export interface NamespacesResponse {
  version: number
  namespaces: Namespace[]
  nodeAclVersions: { node: string; alive: boolean; version: number | null; loadedAt: number | null }[]
}

export interface AuditItem {
  id: number
  actor: string
  action: string
  target: string
  detail: Record<string, unknown>
  createdAt: string
}

export interface PolicyResult {
  policy: string
  requests: number
  requestHitRatio: number
  byteHitRatio: number
  postScanRequestHitRatio: number
  postScanByteHitRatio: number
  hotSetRetained: number
  rejectedAdmissions: number
  evictions: number
  timeline: { request: number; requestHitRatio: number; byteHitRatio: number }[]
}

export interface SimParams {
  capacityMb: number
  zipfS: number
  scanFiles: number
  scanFileMb: number
  requests: number
  seed: number
}

export interface SimResult {
  options: { requests: number; smallFiles: number; largeFiles: number; scanFiles: number; scanFileBytes: number; scanAt: number; capacityBytes: number; zipfS: number }
  totalBytesRequested: number
  scanBytes: number
  results: PolicyResult[]
  durationMs: number
}

export interface ReadOutcome {
  at: number
  path: string
  status: number
  cache: string | null
  node: string | null
  route: string | null
  bytes: number
  ms: number
  etag: string | null
  policy: string | null
  stale: string | null
  error: string | null
}
