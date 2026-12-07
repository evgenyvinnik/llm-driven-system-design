/**
 * Server-assigned ids: a type prefix and a sortable random suffix.
 * @module shared/ids
 */
import { randomBytes } from 'node:crypto'

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`
}
