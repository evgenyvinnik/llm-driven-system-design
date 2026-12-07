/**
 * Structured JSON logging with pino. SERVICE_NAME tells gateway and game-service lines apart.
 * @module shared/logger
 */
import pino from 'pino'

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { service: process.env.SERVICE_NAME || process.env.INSTANCE_NAME || process.env.GATEWAY_NAME || 'online-chess' },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
})
