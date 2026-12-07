/**
 * Routes a command to the game's writer. The lease in Valkey names the owner; if
 * there is none (or the owner is gone), the command goes to the game's preferred
 * live instance, which claims the game. During a failover the gateway keeps
 * retrying until the lease expires and another instance takes over, so a move
 * made during the outage is delayed, not lost. Moves are idempotent by move id,
 * so retrying after a lost response can't apply one twice.
 * @module gateway/router
 */
import type { Redis } from 'ioredis'
import { config } from '../shared/config.js'
import { keys } from '../shared/redis.js'
import { logger } from '../shared/logger.js'
import { routeAttempts } from '../shared/metrics.js'
import type { Command, CommandResult } from '../game/types.js'
import { instanceOf } from '../game-service/lease.js'
import { liveInstances, preferredInstance, type InstanceInfo } from '../game-service/registry.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export class CommandRouter {
  private cache: { at: number; list: InstanceInfo[] } = { at: 0, list: [] }

  constructor(private readonly redis: Redis) {}

  async instances(force = false): Promise<InstanceInfo[]> {
    if (!force && Date.now() - this.cache.at < 500) return this.cache.list
    this.cache = { at: Date.now(), list: await liveInstances(this.redis) }
    return this.cache.list
  }

  private async target(gameId: string, hint?: string): Promise<InstanceInfo | null> {
    const live = await this.instances()
    if (live.length === 0) return null
    const owner = hint ?? instanceOf(await this.redis.get(keys.lease(gameId)))
    const byOwner = owner ? live.find((i) => i.id === owner) : undefined
    if (byOwner) return byOwner
    const preferred = preferredInstance(live.map((i) => i.id), gameId)
    return live.find((i) => i.id === preferred) ?? live[0]
  }

  private async post(url: string, body: unknown): Promise<CommandResult> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': config.internalToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.gateway.commandTimeoutMs),
    })
    if (res.status >= 500) throw new Error(`writer returned ${res.status}`)
    return (await res.json()) as CommandResult
  }

  async send(gameId: string, cmd: Command): Promise<CommandResult & { attempts: number }> {
    return this.call(gameId, `/internal/games/${encodeURIComponent(gameId)}/commands`, cmd)
  }

  /** Asks the preferred writer to load a new game now, so its abort timer and bots start. */
  async claim(gameId: string): Promise<CommandResult & { attempts: number }> {
    return this.call(gameId, `/internal/games/${encodeURIComponent(gameId)}/claim`, {})
  }

  private async call(gameId: string, path: string, body: unknown): Promise<CommandResult & { attempts: number }> {
    const deadline = Date.now() + config.gateway.routeDeadlineMs
    let hint: string | undefined
    let attempts = 0
    while (Date.now() < deadline) {
      attempts++
      const target = await this.target(gameId, hint).catch(() => null)
      hint = undefined
      if (!target) {
        routeAttempts.inc({ outcome: 'no_instances' })
        await sleep(300)
        await this.instances(true).catch(() => undefined)
        continue
      }
      try {
        const result = await this.post(`${target.url}${path}`, body)
        if (result.status === 'not_owner' || result.status === 'lease_busy') {
          routeAttempts.inc({ outcome: result.status })
          hint = result.owner
          await sleep(result.status === 'lease_busy' ? 200 : 20)
          continue
        }
        routeAttempts.inc({ outcome: 'ok' })
        return { ...result, attempts }
      } catch (err) {
        // Unreachable or timed out: the instance may be dead or paused. Its lease will expire.
        routeAttempts.inc({ outcome: 'unreachable' })
        logger.debug({ err: (err as Error).message, target: target.id, gameId }, 'writer unreachable; retrying')
        await this.instances(true).catch(() => undefined)
        await sleep(250)
      }
    }
    routeAttempts.inc({ outcome: 'gave_up' })
    return { status: 'error', reason: 'writer_unavailable', attempts }
  }
}
