/**
 * Structured JSON logging with pino. Each process sets SERVICE_NAME so lines
 * from the api, controller, tracker, origin and each host can be told apart.
 * @module shared/logger
 */
import pino from 'pino'

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  base: { service: process.env.SERVICE_NAME || 'model-distribution' },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: (label) => ({ level: label }) },
})
