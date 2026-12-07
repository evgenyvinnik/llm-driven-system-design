/**
 * Prometheus metrics for a node, computed from the same counters as the
 * dashboard at scrape time.
 * @module node/metrics
 */
import client from 'prom-client'
import type { CacheNode } from './cache-node.js'

export interface NodeMetrics {
  contentType: string
  render(): Promise<string>
}

export function createNodeMetrics(node: CacheNode): NodeMetrics {
  const registry = new client.Registry()
  registry.setDefaultLabels({ node: node.opts.id })
  client.collectDefaultMetrics({ register: registry })
  const requests = new client.Gauge({ name: 'filecache_requests', help: 'Requests by cache status', labelNames: ['status'], registers: [registry] })
  const bytes = new client.Gauge({ name: 'filecache_bytes_served', help: 'Bytes served by cache status', labelNames: ['status'], registers: [registry] })
  const disk = new client.Gauge({ name: 'filecache_disk_bytes', help: 'Disk accounting', labelNames: ['kind'], registers: [registry] })
  const evictions = new client.Gauge({ name: 'filecache_evictions', help: 'Evictions by reason', labelNames: ['reason'], registers: [registry] })
  const origin = new client.Gauge({ name: 'filecache_origin', help: 'Origin traffic', labelNames: ['kind'], registers: [registry] })
  const fills = new client.Gauge({ name: 'filecache_fills_in_flight', help: 'Fills in progress', registers: [registry] })
  return {
    contentType: registry.contentType,
    async render() {
      const s = node.statsDto()
      for (const [k, v] of Object.entries(s.requests)) requests.set({ status: k }, v)
      for (const [k, v] of Object.entries(s.bytes)) bytes.set({ status: k }, v)
      for (const k of ['usedBytes', 'residentBytes', 'fillingBytes', 'pendingFreeBytes', 'transientBytes'] as const) disk.set({ kind: k }, s.disk[k])
      disk.set({ kind: 'budgetBytes' }, s.node.budgetBytes)
      for (const [k, v] of Object.entries(s.evictions)) evictions.set({ reason: k }, v)
      origin.set({ kind: 'bodyFetches' }, s.origin.bodyFetches)
      origin.set({ kind: 'bytes' }, s.origin.bytes)
      origin.set({ kind: 'revalidations' }, s.origin.revalidations)
      origin.set({ kind: 'errors' }, s.origin.errors)
      fills.set(s.fills.inFlight.length)
      return registry.metrics()
    },
  }
}
