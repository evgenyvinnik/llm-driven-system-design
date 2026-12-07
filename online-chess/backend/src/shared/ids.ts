/**
 * Short random ids with a readable prefix (g_ for games, u_ for users, t_ for tickets).
 * @module shared/ids
 */
import { randomBytes } from 'node:crypto'

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('base64url').replace(/[-_]/g, 'x').slice(0, 10).toLowerCase()}`
}
