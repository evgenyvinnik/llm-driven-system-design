/**
 * Strategy registry and seed selection.
 * @module strategies
 */
import { rackRoundRobin } from '../domain/rollout.js'
import { originOnly } from './origin-only.js'
import { rarestFirst } from './rarest-first.js'
import { treeFanout } from './tree.js'
import type { Strategy, StrategyName } from './types.js'

export * from './types.js'
export { buildTree, effectiveParent, treeDepth } from './tree.js'

const STRATEGIES: Record<StrategyName, Strategy> = {
  'rarest-first': rarestFirst,
  tree: treeFanout,
  'origin-only': originOnly,
}

export function getStrategy(name: StrategyName): Strategy {
  return STRATEGIES[name]
}

/** Few-fast seeds: one per rack, round robin, so a rack failure doesn't take every seed. */
export function chooseSeeds(hosts: { id: string; rack: string }[], count: number): string[] {
  return rackRoundRobin(hosts).slice(0, Math.max(1, count))
}
