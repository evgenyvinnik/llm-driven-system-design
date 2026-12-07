export type Role = 'release_engineer' | 'viewer' | 'admin'

export interface User {
  id: string
  username: string
  displayName: string
  role: Role
}

export interface Release {
  id: string
  version: string
  kind: 'release' | 'experiment'
  artifact: string
  fileSize: number
  chunkSize: number
  chunkCount: number
  rootHash: string
  keyId: string
  healthFaultRate: number | null
  notes: string | null
  createdBy: string | null
  createdAt: string
  distributions?: number
  activeHosts?: number
}

export interface ChunkEntry {
  index: number
  size: number
  sha256: string
}

export interface ReleaseDetail {
  release: Release
  envelope: { keyId: string; signature: string; manifest: { version: string; createdAt: string; rootHash: string; chunks: ChunkEntry[]; metadata: { kind: string; notes?: string; healthFault?: { errorRate: number } | null } } }
  verification: { ok: boolean; reason: string | null; publicKey: string }
  distributions: { id: string; strategy: string; status: string; kind: string; startedAt: string }[]
  hostStates: Record<string, number>
}

export interface Bounds {
  originOnlySeconds: number
  singleCopySeconds: number
  hostDownloadSeconds: number
  aggregateUploadSeconds: number
  rackLinkSeconds: number | null
  peerLowerBoundSeconds: number
  binding: string
  pipelineHops: number
  pipelineSeconds: number
  peerEstimateSeconds: number
  speedup: number
}

export interface PerHost {
  id: string
  rack: string
  seconds: number | null
  fromOrigin: number
  sameRack: number
  crossRack: number
  uploaded: number
  corrupt: number
  resumed: number
}

export interface Summary {
  outcome: string
  reason?: string
  timeToAllCompleteS: number | null
  hostsCompleted: number
  hostsLost: string[]
  hostsRejected: number
  slowestHost: { id: string; seconds: number } | null
  medianHostS: number | null
  meanHostS: number | null
  perHost: PerHost[]
  originEgressBytes: number
  originCopies: number
  sameRackBytes: number
  crossRackBytes: number
  corruptRejected: number
  bannedPeers: string[]
  bounds: Bounds
  boundForStrategyS: number
  measuredOverBound: number | null
}

export interface Distribution {
  id: string
  version: string
  kind: string
  strategy: string
  seeding: string
  seeds: string[]
  status: string
  params: { fileSize: number; chunkSize: number; chunkCount: number; hosts: number; originMiBps: number; hostCapMiBps: number; rackLinkMiBps: number; racks: number }
  forgedManifest: boolean
  experimentId: string | null
  trialIndex: number | null
  summary: Summary | null
  startedAt: string
  completedAt: string | null
}

export interface LiveHost {
  id: string
  rack: string
  live: boolean
  state: string
  have: string
  haveCount: number
  downBps: number
  upBps: number
  originBps: number
  sameRackBps: number
  crossRackBps: number
  capMiBps: number
  slowed: boolean
  banned: boolean
  strikes: number
  startedAt: number | null
  completedAt: number | null
  bytesFromOrigin: number
  bytesSameRack: number
  bytesCrossRack: number
  corruptRejected: number
  resumedChunks: number
}

export interface LiveView {
  distributionId: string
  version: string
  strategy: string
  seeding: string
  seeds: string[]
  status: string
  chunkCount: number
  chunkSize: number
  fileSize: number
  startedAt: number
  at: number
  trackerStartedAt: number
  hosts: LiveHost[]
  links: { origin: { bps: number; capBps: number }; racks: { rack: string; upBps: number; downBps: number; capBps: number }[] }
  totals: { bytesFromOrigin: number; bytesSameRack: number; bytesCrossRack: number; corruptRejected: number; complete: number; live: number; rejected: number }
  scores: { source: string; strikes: number; banned: boolean; reporters: string[] }[]
  tree: Record<string, string> | null
}

export interface LiveResponse {
  distribution: Distribution
  live: LiveView | null
  stale: boolean
  staleMs: number | null
}

export interface ServingSample {
  at: number
  demandBps: number
  servedBps: number
  distributionUpBps: number
  satisfaction: number
  latencyMs: number
  errorRate: number
}

export interface FleetHost {
  id: string
  rack: string
  live: boolean
  process: { pid: number | null; status: string; rssKb: number | null; restarts: number } | null
  current: string | null
  previous: string | null
  capMiBps: number | null
  slowed: boolean
  corruptTransitPending: number
  versions: { version: string; state: string; haveCount: number; chunkCount: number }[]
  rates: Record<string, number>
  health: { available?: boolean; healthy?: boolean; errorRate?: number; latencyMs?: number; satisfaction?: number }
  serving: ServingSample[]
}

export interface HostsResponse {
  at: number | null
  stale: boolean
  trackerStartedAt: number | null
  network: { originMiBps: number; originOutage: string; originErrorRate: number; rackLinkMiBps: number; hostNicMiBps: number; defaultCapMiBps: number }
  processes: { name: string; pid: number | null; status: string; rssKb: number | null; restarts: number }[]
  hosts: FleetHost[]
}

export interface RolloutHost {
  hostId: string
  wave: number
  status: string
  fromVersion: string | null
  activatedAt: string | null
  healthyStreak: number
  unhealthyStreak: number
  reason: string | null
  lastProbe: { reachable?: boolean; available?: boolean; healthy?: boolean; version?: string | null; errorRate?: number } | null
}

export interface Rollout {
  id: string
  version: string
  status: string
  currentWave: number
  waves: string[][]
  policy: { maxUnavailable: number; healthyProbes: number; unhealthyProbes: number; bakeMs: number; autoRollback: boolean }
  blocked: string | null
  maxUnavailableObserved: number
  haltedReason: string | null
  createdBy: string | null
  createdAt: string
  finishedAt: string | null
  hosts: RolloutHost[]
}

export interface ExperimentResult {
  trial: number
  label: string
  strategy: string
  seeding: string
  straggler: string | null
  distributionId: string
  status: string
  summary: Summary | null
}

export interface Experiment {
  id: string
  name: string
  kind: string
  params: { fileSizeMiB: number; chunkKiB: number; stragglerMiBps?: number }
  trials: { label: string; strategy: string; seeding: string; straggler?: string | null }[]
  status: string
  currentTrial: number
  results: ExperimentResult[]
  createdAt: string
  completedAt: string | null
}

export interface EventItem {
  id: number
  at: string
  kind: string
  source: string
  distributionId: string | null
  rolloutId: string | null
  hostId: string | null
  detail: Record<string, unknown>
}

export interface EstimatorRun {
  id: string
  version: string
  kind: string
  strategy: string
  seeding: string
  fileSize: number
  hosts: number
  originMiBps: number
  hostCapMiBps: number
  measuredS: number | null
  boundS: number | null
  peerBoundS: number | null
  originOnlyS: number | null
  originCopies: number | null
}

export interface Overview {
  fleet: { hosts: number; live: number; stale: boolean; activeVersions: { version: string; hosts: number }[] }
  latestDistributionId: string | null
  latestRollout: Rollout | null
  counts: { releases: number; distributions: number; experiments: number; corruptCaught: number }
}
