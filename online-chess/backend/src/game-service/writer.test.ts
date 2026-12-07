import { describe, expect, it, vi } from 'vitest'
import { stateFor } from '../game/test-helpers.js'
import type { GameEvent } from '../game/types.js'
import { FencedError, type Change } from './repo.js'
import { GameWriter, type WriterDeps } from './writer.js'

function writer(opts: Parameters<typeof stateFor>[0] = {}, persistImpl?: (v: number, c: Change) => Promise<{ ratingDiffs: null }>) {
  // Writers use the real wall clock, so the abort deadline must be in the real future.
  const { state, chess } = stateFor({ abortDeadlineWall: Date.now() + 60_000, ...opts })
  const events: GameEvent[] = []
  const persisted: Change[] = []
  const deps: WriterDeps = {
    instanceId: 'gs-test',
    lagCapMs: 300,
    botThinkMs: 10,
    bots: new Map(),
    persist: persistImpl ?? (async (_v, c) => (persisted.push(c), { ratingDiffs: null })),
    publish: (e) => events.push(e),
    onEnded: vi.fn(),
    onFenced: vi.fn(),
  }
  return { w: new GameWriter(deps, state, chess), events, persisted, deps, state }
}

describe('GameWriter', () => {
  it('serializes commands that arrive together: exactly one ends the game', async () => {
    const { w, events, state } = writer({ ucis: ['e2e4', 'e7e5'], turnStartMono: performance.now() })
    const results = await Promise.all([
      w.submit({ type: 'move', userId: 'w', moveId: 'm', ply: 2, uci: 'g1f3' }),
      w.submit({ type: 'resign', userId: 'b' }),
      w.submit({ type: 'resign', userId: 'w' }),
      w.submit({ type: 'offer_draw', userId: 'b' }),
    ])
    expect(results.map((r) => r.status)).toEqual(['applied', 'applied', 'rejected', 'rejected'])
    expect(state).toMatchObject({ status: 'finished', result: '1-0', endReason: 'resignation', ply: 3 })
    expect(events.filter((e) => e.end)).toHaveLength(1)
    expect(events.map((e) => e.version)).toEqual([3, 4])
    w.stop()
  })

  it('a fenced write is not applied, stops the writer and reports not_owner', async () => {
    const { w, state, deps, events } = writer({}, async () => {
      throw new FencedError('g_test')
    })
    const r = await w.submit({ type: 'move', userId: 'w', moveId: 'm', ply: 0, uci: 'e2e4' })
    expect(r).toEqual({ status: 'not_owner' })
    expect(state.ply).toBe(0)
    expect(events).toHaveLength(0)
    expect(deps.onFenced).toHaveBeenCalled()
    expect(w.isStopped()).toBe(true)
    expect(await w.submit({ type: 'resign', userId: 'b' })).toEqual({ status: 'not_owner' })
  })

  it('a storage failure leaves memory unchanged, and the retry with the same move id applies once', async () => {
    let fail = true
    const saved: Change[] = []
    const { w, state } = writer({}, async (_v, c) => {
      if (fail) throw new Error('connection reset')
      saved.push(c)
      return { ratingDiffs: null }
    })
    expect(await w.submit({ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' })).toEqual({ status: 'error', reason: 'storage_unavailable' })
    expect(state.ply).toBe(0)
    fail = false
    expect((await w.submit({ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' })).status).toBe('applied')
    expect((await w.submit({ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' })).status).toBe('duplicate')
    expect(saved).toHaveLength(1)
    w.stop()
  })

  it('the server flags a player on its own timer', async () => {
    const { w, events, state } = writer({ ucis: ['e2e4', 'e7e5'], whiteMs: 60, turnStartMono: performance.now() })
    w.armTimers()
    await vi.waitFor(() => expect(state.status).toBe('finished'), { timeout: 2_000 })
    expect(state.endReason).toBe('timeout')
    expect(events.at(-1)?.end?.result).toBe('0-1')
  })

  it('house bots move through the same queue', async () => {
    const { w, state } = writer({ blackId: 'bot' })
    ;(w as unknown as { deps: WriterDeps }).deps.bots.set('bot', 'random')
    await w.submit({ type: 'move', userId: 'w', moveId: 'm1', ply: 0, uci: 'e2e4' })
    await vi.waitFor(() => expect(state.ply).toBe(2), { timeout: 2_000 })
    w.stop()
  })
})
