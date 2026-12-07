/**
 * Simulated serving traffic. Each host has a NIC; its model-serving demand
 * (egress, with a slow per-host wave) competes with distribution uploads. The
 * distribution cap is what stops a release from starving serving: raise the
 * cap to the NIC and served traffic, latency and error rate visibly suffer.
 *
 * After an activation the host is unavailable for a restart window, and a
 * release whose signed manifest carries a health fault serves with that error
 * rate: that's the deliberately unhealthy demo version.
 * @module host/serving
 */

export interface ServingSample {
  at: number
  demandBps: number
  servedBps: number
  distributionUpBps: number
  satisfaction: number
  latencyMs: number
  errorRate: number
}

export interface ServingInputs {
  distributionUpBps: number
  nicBps: number
  available: boolean
  faultErrorRate: number
  hasVersion: boolean
}

const BASE_LATENCY_MS = 20

export class ServingModel {
  private history: ServingSample[] = []
  demandBaseBps: number

  constructor(
    demandBaseBps: number,
    private readonly phase: number,
    private readonly now: () => number = Date.now,
  ) {
    this.demandBaseBps = demandBaseBps
  }

  demandAt(t: number): number {
    // ±1/3 of the base over a 60 s wave, offset per host.
    return Math.max(0, this.demandBaseBps * (1 + Math.sin(t / 9549 + this.phase) / 3))
  }

  /** A fresh reading, not recorded: what a health probe sees right now. */
  evaluate(inputs: ServingInputs): ServingSample {
    const at = this.now()
    const demand = inputs.hasVersion && inputs.available ? this.demandAt(at) : 0
    const capacity = Math.max(0, inputs.nicBps - inputs.distributionUpBps)
    const served = Math.min(demand, capacity)
    const satisfaction = demand > 0 ? served / demand : 1
    const utilization = Math.min(0.99, (served + inputs.distributionUpBps) / inputs.nicBps)
    const latencyMs = Math.min(2000, BASE_LATENCY_MS / Math.max(0.02, 1 - utilization))
    const dropped = 1 - satisfaction
    const errorRate = !inputs.hasVersion || !inputs.available ? 0 : Math.min(1, 0.002 + inputs.faultErrorRate + dropped * 0.5)
    return { at, demandBps: demand, servedBps: served, distributionUpBps: inputs.distributionUpBps, satisfaction, latencyMs, errorRate }
  }

  /** Records a reading into the one-minute history the hosts page plots. */
  sample(inputs: ServingInputs): ServingSample {
    const s = this.evaluate(inputs)
    this.history.push(s)
    if (this.history.length > 60) this.history.shift()
    return s
  }

  latest(): ServingSample | null {
    return this.history[this.history.length - 1] ?? null
  }

  recent(n = 30): ServingSample[] {
    return this.history.slice(-n)
  }
}
