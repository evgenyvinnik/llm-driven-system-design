/**
 * Authorization at the cache. Each node keeps a snapshot of namespaces and
 * grants, versioned by `acl_state.version` in PostgreSQL. Every request is
 * checked against it before the index is consulted, so a hot cached file is
 * never served to someone who can't read its namespace. Admins read all.
 * @module node/acl
 */
import type { Identity } from '../shared/identity.js'

export interface NamespacePolicy {
  name: string
  displayName: string
  /** Serve without revalidating for this long after the origin last confirmed the version. */
  maxAgeSeconds: number
  /** During an origin failure, serve a cached version that is stale by at most this much (0 = never). */
  staleIfErrorSeconds: number
}

export interface Grant {
  namespace: string
  principalType: 'user' | 'tenant'
  principal: string
}

export interface AclSnapshot {
  version: number
  loadedAt: number
  namespaces: Map<string, NamespacePolicy>
  grants: Set<string>
}

export interface AclProvider {
  current(): AclSnapshot | null
  onChange(listener: (snap: AclSnapshot) => void): void
}

export function grantKey(g: Grant): string {
  return `${g.namespace}|${g.principalType}|${g.principal}`
}

export function buildSnapshot(version: number, namespaces: NamespacePolicy[], grants: Grant[]): AclSnapshot {
  return {
    version,
    loadedAt: Date.now(),
    namespaces: new Map(namespaces.map((n) => [n.name, n])),
    grants: new Set(grants.map(grantKey)),
  }
}

export function canRead(snap: AclSnapshot, who: Identity, namespace: string): boolean {
  if (!snap.namespaces.has(namespace)) return false
  if (who.role === 'admin') return true
  return snap.grants.has(`${namespace}|user|${who.userId}`) || snap.grants.has(`${namespace}|tenant|${who.tenant}`)
}

/** A fixed or hand-updated ACL, for tests and the simulator. */
export class StaticAcl implements AclProvider {
  private listeners: ((s: AclSnapshot) => void)[] = []
  constructor(private snap: AclSnapshot) {}
  current(): AclSnapshot {
    return this.snap
  }
  onChange(listener: (s: AclSnapshot) => void): void {
    this.listeners.push(listener)
  }
  set(snap: AclSnapshot): void {
    this.snap = snap
    for (const l of this.listeners) l(snap)
  }
}
