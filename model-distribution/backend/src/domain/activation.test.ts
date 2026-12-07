import { describe, expect, it } from 'vitest'
import { ActivationError, canTransition, checkActivatable, chooseEvictions, isAtLeastVerified } from './activation.js'

describe('host activation state machine', () => {
  it('moves downloading → verified → staged → active, and back to staged when replaced', () => {
    expect(canTransition('downloading', 'verified')).toBe(true)
    expect(canTransition('verified', 'staged')).toBe(true)
    expect(canTransition('staged', 'active')).toBe(true)
    expect(canTransition('active', 'staged')).toBe(true)
  })

  it('never activates something that was not verified and staged', () => {
    expect(canTransition('downloading', 'active')).toBe(false)
    expect(canTransition('verified', 'active')).toBe(false)
    expect(canTransition('rejected', 'active')).toBe(false)
    expect(() => checkActivatable('downloading')).toThrowError(ActivationError)
    expect(() => checkActivatable('rejected')).toThrowError(/nothing activates before it is verified/)
    expect(() => checkActivatable('verified')).toThrowError(/not staged/)
    expect(() => checkActivatable(undefined)).toThrowError(/not on this host/)
    expect(() => checkActivatable('staged')).not.toThrow()
  })

  it('corruption found at staging sends a version back to downloading; an active one cannot be evicted', () => {
    expect(canTransition('staged', 'downloading')).toBe(true)
    expect(canTransition('active', 'evicted')).toBe(false)
    expect(isAtLeastVerified('staged')).toBe(true)
    expect(isAtLeastVerified('downloading')).toBe(false)
  })

  it('evicts oldest versions but never current, previous (rollback target) or incoming', () => {
    const versions = [
      { version: 'v1', state: 'staged' as const, touchedAt: 1 },
      { version: 'v2', state: 'staged' as const, touchedAt: 2 },
      { version: 'v3', state: 'active' as const, touchedAt: 3 },
      { version: 'v4', state: 'verified' as const, touchedAt: 4 },
    ]
    expect(chooseEvictions(versions, { current: 'v3', previous: 'v2', incoming: 'v5' }, 3)).toEqual(['v1', 'v4'])
    expect(chooseEvictions(versions, { current: 'v3', previous: 'v1', incoming: 'v4' }, 3)).toEqual(['v2'])
    expect(chooseEvictions(versions.slice(0, 2), { current: 'v2', previous: 'v1', incoming: 'v3' }, 3)).toEqual([])
    // A version a running distribution still wants is pinned, so two downloads can't evict each other in a loop.
    expect(chooseEvictions(versions, { current: 'v3', previous: 'v2', incoming: 'v5', pinned: ['v1'] }, 3)).toEqual(['v4'])
  })
})
