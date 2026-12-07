/**
 * Gateway entry point: REST API plus the WebSocket endpoint on one port.
 * Gateways hold connections and no game state; run two of them (gw-a, gw-b).
 * @module gateway/index
 */
import { createServer } from 'node:http'
import { config } from '../shared/config.js'
import { logger } from '../shared/logger.js'
import { redis } from '../shared/redis.js'
import { pool } from '../shared/db.js'
import { createGatewayApp } from './app.js'
import { CommandRouter } from './router.js'
import { GatewaySockets } from './ws-server.js'

process.env.SERVICE_NAME ||= config.gatewayName
const router = new CommandRouter(redis())
const sockets = new GatewaySockets(redis(), router)
const app = createGatewayApp(router, () => sockets.socketCount())
const server = createServer(app)
sockets.attach(server)

server.listen(config.port, () => logger.info({ gateway: config.gatewayName, port: config.port }, 'gateway listening'))
server.on('error', (err) => {
  logger.fatal({ err }, 'gateway failed to start')
  process.exit(1)
})

function shutdown() {
  sockets.close()
  server.close()
  void pool.end().catch(() => undefined)
  setTimeout(() => process.exit(0), 300)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
