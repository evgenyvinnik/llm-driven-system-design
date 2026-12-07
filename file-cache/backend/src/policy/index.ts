/**
 * Policy factory.
 * @module policy
 */
import { LruPolicy } from './lru.js'
import { SlruPolicy } from './slru.js'
import { TinyLfuPolicy } from './tinylfu.js'
import type { EvictionPolicy, PolicyName, PolicyOptions } from './types.js'

export type { EvictionPolicy, PolicyName, AdmissionDecision } from './types.js'

export function createPolicy(name: PolicyName, opts: PolicyOptions & { expectedItems?: number }): EvictionPolicy {
  if (name === 'lru') return new LruPolicy(opts)
  if (name === 'slru') return new SlruPolicy(opts)
  return new TinyLfuPolicy({ ...opts, rule: name === 'tinylfu-av' ? 'aggregate' : 'each-victim' })
}

/** `ns/path@etag` → `ns/path`: frequency follows the file across versions. */
export function pathOfKey(key: string): string {
  const at = key.lastIndexOf('@')
  return at > 0 ? key.slice(0, at) : key
}
