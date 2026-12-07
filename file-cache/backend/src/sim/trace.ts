/**
 * Synthetic trace: a Zipf workload over many small files and a few large
 * ones, with a one-time sequential scan of huge files inserted part-way
 * through. The scan is the adversary: every file in it is read once, and
 * together they are bigger than the cache.
 * @module sim/trace
 */
import { logUniform, mulberry32, zipfSampler } from './prng.js'

export interface TraceOptions {
  seed: number
  requests: number
  smallFiles: number
  largeFiles: number
  zipfS: number
  smallMinBytes: number
  smallMaxBytes: number
  largeMinBytes: number
  largeMaxBytes: number
  scanFiles: number
  scanFileBytes: number
  /** Where the scan starts, as a fraction of the trace. */
  scanAt: number
}

export interface TraceRequest {
  key: string
  size: number
  scan: boolean
}

export interface Trace {
  requests: TraceRequest[]
  scanStart: number
  scanEnd: number
  /** The most popular small files: what the scan must not flush. */
  hotSet: string[]
}

export const DEFAULT_TRACE: TraceOptions = {
  seed: 42,
  requests: 60_000,
  smallFiles: 3000,
  largeFiles: 40,
  zipfS: 0.9,
  smallMinBytes: 4 * 1024,
  smallMaxBytes: 256 * 1024,
  largeMinBytes: 4 * 1024 * 1024,
  largeMaxBytes: 48 * 1024 * 1024,
  scanFiles: 12,
  scanFileBytes: 64 * 1024 * 1024,
  scanAt: 0.5,
}

export function buildTrace(opts: TraceOptions): Trace {
  const rand = mulberry32(opts.seed)
  const files: { key: string; size: number; small: boolean }[] = []
  for (let i = 0; i < opts.smallFiles; i++) files.push({ key: `small/${i}`, size: logUniform(opts.smallMinBytes, opts.smallMaxBytes, rand), small: true })
  for (let i = 0; i < opts.largeFiles; i++) files.push({ key: `large/${i}`, size: logUniform(opts.largeMinBytes, opts.largeMaxBytes, rand), small: false })
  // Shuffle popularity so large files are spread across ranks, not all cold.
  for (let i = files.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[files[i], files[j]] = [files[j], files[i]]
  }
  const sample = zipfSampler(files.length, opts.zipfS, rand)
  const requests: TraceRequest[] = []
  const scanStart = Math.floor(opts.requests * opts.scanAt)
  for (let i = 0; i < opts.requests; i++) {
    if (i === scanStart) {
      for (let s = 0; s < opts.scanFiles; s++) requests.push({ key: `scan/${s}`, size: opts.scanFileBytes, scan: true })
    }
    const f = files[sample()]
    requests.push({ key: f.key, size: f.size, scan: false })
  }
  const hotSet = files.filter((f) => f.small).slice(0, 200).map((f) => f.key)
  return { requests, scanStart, scanEnd: scanStart + opts.scanFiles, hotSet }
}
