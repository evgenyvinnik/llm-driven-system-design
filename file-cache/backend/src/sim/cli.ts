/**
 * `npm run sim`: prints the policy comparison for the default trace (or one
 * shaped by env: SIM_CAPACITY_MB, SIM_REQUESTS, SIM_ZIPF, SIM_SCAN_FILES, SIM_SEED).
 * @module sim/cli
 */
import { float, int } from '../shared/config.js'
import { runSimulation } from './simulator.js'

const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(7)
const result = runSimulation({
  capacityBytes: int('SIM_CAPACITY_MB', 256) * 1024 * 1024,
  requests: int('SIM_REQUESTS', 60_000),
  zipfS: float('SIM_ZIPF', 0.9),
  scanFiles: int('SIM_SCAN_FILES', 12),
  seed: int('SIM_SEED', 42),
})
const o = result.options
console.log(`trace: ${o.requests} requests, ${o.smallFiles} small + ${o.largeFiles} large files, zipf s=${o.zipfS}, scan ${o.scanFiles} x ${o.scanFileBytes >> 20} MiB at ${o.scanAt * 100}%`)
console.log(`cache: ${o.capacityBytes >> 20} MiB   (${result.durationMs} ms)`)
console.log('policy    req-hit  byte-hit  post-scan req  post-scan byte  hot set kept  rejected')
for (const r of result.results) {
  console.log(`${r.policy.padEnd(8)} ${pct(r.requestHitRatio)}  ${pct(r.byteHitRatio)}        ${pct(r.postScanRequestHitRatio)}         ${pct(r.postScanByteHitRatio)}       ${pct(r.hotSetRetained)}  ${String(r.rejectedAdmissions).padStart(8)}`)
}
