import { describe, expect, it } from 'vitest'
import { applyProbe, decide, DEFAULT_POLICY, planWaves, promote, type HostRolloutRecord, type HostView, type Probe, type RolloutState } from './rollout.js'

const hosts = Array.from({ length: 8 }, (_, i) => ({ id: `h0${i + 1}`, rack: `r${Math.floor(i / 2) + 1}` }))
const ok = (version: string | null): Probe => ({ reachable: true, available: true, healthy: true, version, errorRate: 0.002 })
const rec = (hostId: string, wave: number, patch: Partial<HostRolloutRecord> = {}): HostRolloutRecord => ({
  hostId,
  wave,
  status: 'pending',
  fromVersion: 'v1',
  activatedAt: null,
  healthyStreak: 0,
  unhealthyStreak: 0,
  ...patch,
})

function setup(waves: string[][], over: Partial<RolloutState> = {}) {
  const state: RolloutState = { status: 'running', version: 'v2', currentWave: 0, waves, waveCompletedAt: null, policy: { ...DEFAULT_POLICY, maxUnavailable: 2, bakeMs: 0 }, ...over }
  const views = new Map<string, HostView>()
  waves.forEach((w, i) => w.forEach((id) => views.set(id, { hostId: id, probe: ok('v1'), targetState: 'staged', record: rec(id, i) })))
  return { state, views }
}

describe('wave planning', () => {
  it('starts with one canary and spreads later waves across racks', () => {
    const waves = planWaves(hosts, [25, 50, 100])
    expect(waves.map((w) => w.length)).toEqual([1, 1, 2, 4])
    expect(waves[0]).toEqual(['h01'])
    expect(waves.flat().sort()).toEqual(hosts.map((h) => h.id))
    expect(new Set(waves[3].map((id) => hosts.find((h) => h.id === id)!.rack)).size).toBe(4)
  })
})

describe('rollout decisions', () => {
  it('activates the canary, then waits for a person to promote', () => {
    const { state, views } = setup([['h01'], ['h02', 'h03']])
    const d1 = decide(state, [...views.values()], 0)
    expect(d1.actions).toContainEqual({ type: 'activate', hostIds: ['h01'] })
    views.set('h01', { ...views.get('h01')!, probe: ok('v2'), targetState: 'active', record: rec('h01', 0, { status: 'healthy', activatedAt: 0 }) })
    expect(decide(state, [...views.values()], 1000).status).toBe('awaiting_promotion')
  })

  it('never activates a host whose copy is not staged', () => {
    const { state, views } = setup([['h01']])
    views.set('h01', { ...views.get('h01')!, targetState: 'downloading' })
    const d = decide(state, [...views.values()], 0)
    expect(d.actions.some((a) => a.type === 'activate')).toBe(false)
    expect(d.blocked).toMatch(/verify and stage/)
    views.set('h01', { ...views.get('h01')!, targetState: 'verified' })
    expect(decide(state, [...views.values()], 0).actions).toContainEqual({ type: 'stage', hostIds: ['h01'] })
  })

  it('keeps unavailable hosts across the fleet within maxUnavailable', () => {
    const { state, views } = setup([['h01'], ['h02', 'h03', 'h04', 'h05']], { currentWave: 1 })
    views.set('h08', { hostId: 'h08', probe: { ...ok('v1'), reachable: false }, targetState: null, record: rec('h08', 1, { status: 'skipped' }) })
    const d = decide(state, [...views.values()], 0)
    const act = d.actions.find((a) => a.type === 'activate')
    expect(d.unavailable).toBe(1)
    expect(act).toEqual({ type: 'activate', hostIds: ['h02'] })
    // With the two slots used, nothing more starts.
    const busy = [...views.values()].map((v) => (v.hostId === 'h02' ? { ...v, record: { ...v.record, status: 'activating' as const } } : v))
    expect(decide(state, busy, 0).actions.some((a) => a.type === 'activate')).toBe(false)
  })

  it('one failed probe does not skip a waiting host; a host the tracker lost is skipped', () => {
    const { state, views } = setup([['h01'], ['h02']])
    views.set('h01', { ...views.get('h01')!, probe: { ...ok('v1'), reachable: false } })
    const d = decide(state, [...views.values()], 0)
    expect(d.records.find((r) => r.hostId === 'h01')!.status).toBe('pending')
    expect(d.status).toBe('running')
    views.set('h01', { ...views.get('h01')!, lost: true })
    const d2 = decide(state, [...views.values()], 0)
    expect(d2.records.find((r) => r.hostId === 'h01')!.status).toBe('skipped')
  })

  it('a failed health check halts and rolls back every host that switched', () => {
    const { state, views } = setup([['h01'], ['h02', 'h03']], { currentWave: 1 })
    views.set('h01', { ...views.get('h01')!, probe: ok('v2'), targetState: 'active', record: rec('h01', 0, { status: 'healthy' }) })
    views.set('h02', { ...views.get('h02')!, probe: ok('v2'), targetState: 'active', record: rec('h02', 1, { status: 'failed', reason: 'error rate 35%' }) })
    const d = decide(state, [...views.values()], 0)
    expect(d.status).toBe('rolling_back')
    expect(d.actions).toContainEqual({ type: 'rollback', hostIds: ['h01', 'h02'] })
    expect(d.actions.find((a) => a.type === 'event' && a.kind === 'rollout_halted')).toBeTruthy()
    expect(d.actions.some((a) => a.type === 'activate')).toBe(false)
  })

  it('halts without rolling back when autoRollback is off, and finishes a rollback once hosts serve the old version', () => {
    const { state, views } = setup([['h01']], { policy: { ...DEFAULT_POLICY, autoRollback: false } })
    views.set('h01', { ...views.get('h01')!, record: rec('h01', 0, { status: 'failed' }) })
    expect(decide(state, [...views.values()], 0).status).toBe('halted')
    const back = { ...state, status: 'rolling_back' as const }
    views.set('h01', { ...views.get('h01')!, probe: ok('v1'), record: rec('h01', 0, { status: 'rolled_back' }) })
    expect(decide(back, [...views.values()], 0).status).toBe('rolled_back')
  })

  it('probe folding: consecutive unhealthy probes fail a host, healthy ones finish it', () => {
    const policy = DEFAULT_POLICY
    let r = rec('h01', 0, { status: 'activating', activatedAt: 0 })
    const bad: Probe = { ...ok('v2'), healthy: false, errorRate: 0.35 }
    r = applyProbe(r, bad, 'v2', policy, 100)
    expect(r.status).toBe('activating')
    r = applyProbe(r, bad, 'v2', policy, 200)
    expect(r.status).toBe('failed')
    expect(r.reason).toMatch(/35%/)
    let g = rec('h02', 0, { status: 'activating', activatedAt: 0 })
    for (let i = 0; i < 3; i++) g = applyProbe(g, ok('v2'), 'v2', policy, 100 * i)
    expect(g.status).toBe('healthy')
    // A probe still showing the old version (restart not finished) counts for nothing.
    expect(applyProbe(rec('h03', 0, { status: 'activating', activatedAt: 0 }), ok('v1'), 'v2', policy, 10).healthyStreak).toBe(0)
  })

  it('promotion is idempotent on the wave the person saw', () => {
    const state: RolloutState = { status: 'awaiting_promotion', version: 'v2', currentWave: 0, waves: [['h01'], ['h02']], waveCompletedAt: 0, policy: DEFAULT_POLICY }
    const p = promote(state, 0)
    expect(p).toEqual({ ok: true, next: { status: 'running', currentWave: 1, waveCompletedAt: null } })
    expect(promote({ ...state, status: 'running', currentWave: 1 }, 0).ok).toBe(true)
    expect(promote({ ...state, status: 'halted' }, 0).ok).toBe(false)
  })
})
