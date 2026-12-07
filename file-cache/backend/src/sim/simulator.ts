/**
 * Trace-driven policy comparison. Replays one trace against each policy with
 * the same byte budget and reports request and byte hit ratios overall and in
 * the window right after the scan, the share of the hot set that survived the
 * scan, and a hit-ratio timeline. Uses the same policy classes as the nodes.
 * @module sim/simulator
 */
import { createPolicy, type PolicyName } from '../policy/index.js'
import { buildTrace, DEFAULT_TRACE, type Trace, type TraceOptions } from './trace.js'

export interface SimulationOptions extends TraceOptions {
  capacityBytes: number
  policies: PolicyName[]
  /** Requests after the scan counted in the post-scan window. */
  postScanWindow: number
  buckets: number
  maxObjectFraction: number
}

export interface PolicyResult {
  policy: PolicyName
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

export interface SimulationResult {
  options: SimulationOptions
  totalBytesRequested: number
  scanBytes: number
  results: PolicyResult[]
  durationMs: number
}

export const DEFAULT_SIMULATION: SimulationOptions = {
  ...DEFAULT_TRACE,
  capacityBytes: 256 * 1024 * 1024,
  policies: ['lru', 'slru', 'tinylfu', 'tinylfu-av'],
  postScanWindow: 5000,
  buckets: 24,
  maxObjectFraction: 0.5,
}

function ratio(a: number, b: number): number {
  return b > 0 ? a / b : 0
}

export function simulatePolicy(trace: Trace, name: PolicyName, opts: SimulationOptions): PolicyResult {
  const policy = createPolicy(name, { capacity: opts.capacityBytes, maxObjectFraction: opts.maxObjectFraction, expectedItems: opts.smallFiles + opts.largeFiles })
  const resident = new Map<string, number>()
  let used = 0
  let hits = 0
  let hitBytes = 0
  let bytes = 0
  let postHits = 0
  let postHitBytes = 0
  let postReq = 0
  let postBytes = 0
  let rejected = 0
  let evictions = 0
  let hotSetRetained = 0
  const timeline: PolicyResult['timeline'] = []
  const bucketSize = Math.max(1, Math.ceil(trace.requests.length / opts.buckets))
  let bHits = 0
  let bHitBytes = 0
  let bReq = 0
  let bBytes = 0

  trace.requests.forEach((req, i) => {
    policy.recordAccess(req.key)
    const hit = resident.has(req.key)
    if (hit) {
      policy.onHit(req.key)
      hits++
      hitBytes += req.size
    } else {
      const need = used + req.size - opts.capacityBytes
      const decision = policy.admit(req.key, req.size, need, () => true)
      if (decision.admit) {
        for (const v of decision.victims) {
          used -= resident.get(v) ?? 0
          resident.delete(v)
          policy.remove(v)
          evictions++
        }
        resident.set(req.key, req.size)
        used += req.size
        policy.insert(req.key, req.size)
      } else rejected++
    }
    bytes += req.size
    if (i >= trace.scanEnd && i < trace.scanEnd + opts.postScanWindow) {
      postReq++
      postBytes += req.size
      if (hit) {
        postHits++
        postHitBytes += req.size
      }
    }
    if (i === trace.scanEnd - 1) hotSetRetained = ratio(trace.hotSet.filter((k) => resident.has(k)).length, trace.hotSet.length)
    bReq++
    bBytes += req.size
    if (hit) {
      bHits++
      bHitBytes += req.size
    }
    if (bReq === bucketSize || i === trace.requests.length - 1) {
      timeline.push({ request: i + 1, requestHitRatio: ratio(bHits, bReq), byteHitRatio: ratio(bHitBytes, bBytes) })
      bHits = bHitBytes = bReq = bBytes = 0
    }
  })

  return {
    policy: name,
    requests: trace.requests.length,
    requestHitRatio: ratio(hits, trace.requests.length),
    byteHitRatio: ratio(hitBytes, bytes),
    postScanRequestHitRatio: ratio(postHits, postReq),
    postScanByteHitRatio: ratio(postHitBytes, postBytes),
    hotSetRetained,
    rejectedAdmissions: rejected,
    evictions,
    timeline,
  }
}

export function runSimulation(partial: Partial<SimulationOptions> = {}): SimulationResult {
  const started = Date.now()
  const options: SimulationOptions = { ...DEFAULT_SIMULATION, ...partial }
  const trace = buildTrace(options)
  const results = options.policies.map((p) => simulatePolicy(trace, p, options))
  return {
    options,
    totalBytesRequested: trace.requests.reduce((s, r) => s + r.size, 0),
    scanBytes: options.scanFiles * options.scanFileBytes,
    results,
    durationMs: Date.now() - started,
  }
}
