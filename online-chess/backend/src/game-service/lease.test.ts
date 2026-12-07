import { describe, expect, it } from 'vitest'
import { instanceOf, MemoryLeaseStore } from './lease.js'
import { preferredInstance } from './registry.js'

describe('writer leases', () => {
  it('one holder at a time; a second instance is refused until expiry', async () => {
    let now = 0
    const store = new MemoryLeaseStore(() => now)
    expect(await store.acquire('g1', 'gs-a|1', 3_000)).toBe(true)
    expect(await store.acquire('g1', 'gs-b|1', 3_000)).toBe(false)
    now = 2_999
    expect(await store.acquire('g1', 'gs-b|1', 3_000)).toBe(false)
    now = 3_000
    expect(await store.acquire('g1', 'gs-b|1', 3_000)).toBe(true)
    expect(instanceOf(await store.holder('g1'))).toBe('gs-b')
  })

  it('renewal keeps the lease only for the exact holder; a writer that slept past expiry learns it lost', async () => {
    let now = 0
    const store = new MemoryLeaseStore(() => now)
    await store.acquire('g1', 'gs-a|1', 3_000)
    now = 2_000
    expect(await store.renewMany([{ gameId: 'g1', holder: 'gs-a|1' }], 3_000)).toEqual([true])
    now = 4_500
    expect(await store.renewMany([{ gameId: 'g1', holder: 'gs-a|1' }], 3_000)).toEqual([true])
    // gs-a pauses for 10 s; gs-b takes over; gs-a wakes and tries to renew.
    now = 15_000
    expect(await store.acquire('g1', 'gs-b|7', 3_000)).toBe(true)
    expect(await store.renewMany([{ gameId: 'g1', holder: 'gs-a|1' }], 3_000)).toEqual([false])
    // Same instance, different acquisition (nonce): also refused.
    expect(await store.renewMany([{ gameId: 'g1', holder: 'gs-b|8' }], 3_000)).toEqual([false])
    expect(await store.release('g1', 'gs-a|1')).toBe(false)
    expect(await store.release('g1', 'gs-b|7')).toBe(true)
    expect(await store.holder('g1')).toBeNull()
  })

  it('rendezvous hashing: stable preference, and losing an instance only moves its games', () => {
    const games = Array.from({ length: 200 }, (_, i) => `g${i}`)
    const two = games.map((g) => preferredInstance(['gs-a-1', 'gs-b-2'], g))
    const counts = { a: two.filter((x) => x === 'gs-a-1').length, b: two.filter((x) => x === 'gs-b-2').length }
    expect(counts.a).toBeGreaterThan(60)
    expect(counts.b).toBeGreaterThan(60)
    const three = games.map((g) => preferredInstance(['gs-a-1', 'gs-b-2', 'gs-c-3'], g))
    // Adding gs-c only takes games from the others; nothing moves between gs-a and gs-b.
    games.forEach((_, i) => {
      if (three[i] !== 'gs-c-3') expect(three[i]).toBe(two[i])
    })
    expect(preferredInstance([], 'g1')).toBeNull()
  })
})
