/**
 * Prometheus metrics. Each process (gateway or game service) exposes its own registry on /metrics.
 * @module shared/metrics
 */
import client from 'prom-client'

export const registry = new client.Registry()
client.collectDefaultMetrics({ register: registry })

/** Game service: time a command spends inside the writer, from receipt to reply. */
export const commandDuration = new client.Histogram({
  name: 'chess_writer_command_seconds',
  help: 'Writer processing time per command, including the PostgreSQL commit',
  labelNames: ['type', 'outcome'],
  buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1],
  registers: [registry],
})

export const leaseEvents = new client.Counter({
  name: 'chess_lease_events_total',
  help: 'Writer lease events (acquire, takeover, lost, fenced, release)',
  labelNames: ['event'],
  registers: [registry],
})

export const gamesOwned = new client.Gauge({
  name: 'chess_games_owned',
  help: 'Games currently loaded in this writer',
  registers: [registry],
})

export const gameEnds = new client.Counter({
  name: 'chess_game_ends_total',
  help: 'Finished games by end reason',
  labelNames: ['reason'],
  registers: [registry],
})

export const pairings = new client.Counter({
  name: 'chess_pairings_total',
  help: 'Matchmaking pairs created',
  labelNames: ['time_control'],
  registers: [registry],
})

/** Gateway: open sockets by role. */
export const sockets = new client.Gauge({
  name: 'chess_gateway_sockets',
  help: 'Open WebSocket connections on this gateway',
  registers: [registry],
})

export const routeAttempts = new client.Counter({
  name: 'chess_gateway_route_attempts_total',
  help: 'Gateway → writer routing attempts by outcome (ok, not_owner, lease_busy, unreachable, gave_up)',
  labelNames: ['outcome'],
  registers: [registry],
})

export const commandRoundTrip = new client.Histogram({
  name: 'chess_gateway_command_seconds',
  help: 'Gateway-measured time from a client command to the writer reply, including reroutes',
  labelNames: ['type'],
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [registry],
})
