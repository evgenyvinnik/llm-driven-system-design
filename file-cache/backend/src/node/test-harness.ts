/**
 * Test harness: a real origin proxy (over the in-memory blobstore; each test
 * file mocks ../origin/blobstore.js) and a real cache node on ephemeral ports.
 * Not a test file itself.
 * @module node/test-harness
 */
import { createHash, randomBytes } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import http, { type IncomingMessage, type Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { createOriginApp, OriginStats } from '../origin/app.js'
import { ChaosState } from '../origin/chaos.js'
import * as mem from '../origin/memory-blobstore.js'
import type { PolicyName } from '../policy/index.js'
import { config } from '../shared/config.js'
import { signIdentity, type Identity } from '../shared/identity.js'
import { buildSnapshot, StaticAcl, type Grant, type NamespacePolicy } from './acl.js'
import { createNodeApp } from './app.js'
import { CacheNode } from './cache-node.js'
import { OriginClient } from './origin-client.js'

export const MB = 1024 * 1024
export const SECRET = 'test-identity-secret'
export const alice: Identity = { userId: 'u_alice', username: 'alice', tenant: 'tenant-a', role: 'member' }
export const bob: Identity = { userId: 'u_bob', username: 'bob', tenant: 'tenant-b', role: 'member' }

export const NAMESPACES: NamespacePolicy[] = [
  { name: 'tenant-a', displayName: 'A', maxAgeSeconds: 30, staleIfErrorSeconds: 600 },
  { name: 'tenant-b', displayName: 'B', maxAgeSeconds: 30, staleIfErrorSeconds: 0 },
  { name: 'fast', displayName: 'Always revalidate, stale allowed', maxAgeSeconds: 0, staleIfErrorSeconds: 600 },
  { name: 'strict', displayName: 'Always revalidate, never stale', maxAgeSeconds: 0, staleIfErrorSeconds: 0 },
]
export const GRANTS: Grant[] = [
  { namespace: 'tenant-a', principalType: 'tenant', principal: 'tenant-a' },
  { namespace: 'tenant-b', principalType: 'tenant', principal: 'tenant-b' },
  { namespace: 'fast', principalType: 'tenant', principal: 'tenant-a' },
  { namespace: 'strict', principalType: 'tenant', principal: 'tenant-a' },
]

export const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export async function listen(server: Server | ReturnType<typeof http.createServer>): Promise<string> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

export async function tempDir(): Promise<string> {
  return fsp.mkdtemp(path.join(process.env.TEST_TMPDIR ?? os.tmpdir(), 'fc-node-'))
}

export interface HarnessOptions {
  budgetMb?: number
  policy?: PolicyName
  bandwidthBps?: number
  latencyMs?: number
  high?: number
  low?: number
  dir?: string
  maxObjectFraction?: number
}

export async function startOrigin(bandwidthBps = 0, latencyMs = 0) {
  const chaos = new ChaosState(latencyMs, bandwidthBps)
  const stats = new OriginStats()
  const server = createOriginApp(chaos, stats).listen(0, '127.0.0.1')
  await new Promise<void>((r) => server.once('listening', () => r()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, chaos, stats, close: () => new Promise<void>((r) => server.close(() => r())), server }
}

export async function startNode(originUrl: string, acl: StaticAcl, opts: HarnessOptions = {}) {
  const dir = opts.dir ?? (await tempDir())
  const node = new CacheNode({
    id: 'node-t',
    dataDir: dir,
    budgetBytes: (opts.budgetMb ?? 64) * MB,
    highWatermark: opts.high ?? 0.9,
    lowWatermark: opts.low ?? 0.8,
    policy: opts.policy ?? 'tinylfu',
    maxObjectFraction: opts.maxObjectFraction ?? 0.5,
    originConcurrency: 8,
    origin: new OriginClient({ baseUrl: originUrl, token: config.internalToken, timeoutMs: 2000, idleMs: 5000 }),
    acl,
    checkpointMs: 200,
    evictIntervalMs: 100,
  })
  await node.start()
  const server = createNodeApp(node, { identitySecret: SECRET }).listen(0, '127.0.0.1')
  await new Promise<void>((r) => server.once('listening', () => r()))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    node,
    url,
    dir,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
      await node.stop()
    },
  }
}

export async function startHarness(opts: HarnessOptions = {}) {
  mem.__reset()
  const origin = await startOrigin(opts.bandwidthBps ?? 0, opts.latencyMs ?? 0)
  const acl = new StaticAcl(buildSnapshot(1, NAMESPACES, GRANTS))
  const n = await startNode(origin.url, acl, opts)
  const h = {
    origin,
    acl,
    ...n,
    async put(key: string, size: number): Promise<Buffer> {
      const bytes = randomBytes(size)
      await mem.putWithManifest(key, bytes, 1)
      return bytes
    },
    headers(who: Identity = alice, extra: Record<string, string> = {}) {
      return { 'x-fc-identity': signIdentity(who, SECRET, 60), ...extra }
    },
    get(p: string, who: Identity = alice, extra: Record<string, string> = {}, signal?: AbortSignal) {
      return fetch(`${n.url}/files/${p}`, { headers: h.headers(who, extra), signal })
    },
    async getBody(p: string, who: Identity = alice, extra: Record<string, string> = {}) {
      const res = await h.get(p, who, extra)
      return { res, body: Buffer.from(await res.arrayBuffer()) }
    },
    /** Reads the first chunk, then stops reading until resume() (backpressure stalls the node's pump). */
    slowReader(p: string, who: Identity = alice, extra: Record<string, string> = {}) {
      return new Promise<{ res: IncomingMessage; resume: () => Promise<Buffer> }>((resolve, reject) => {
        const req = http.get(`${n.url}/files/${p}`, { headers: h.headers(who, extra), agent: false }, (res) => {
          const chunks: Buffer[] = []
          res.once('data', (c: Buffer) => {
            chunks.push(c)
            res.pause()
            resolve({
              res,
              resume: () =>
                new Promise<Buffer>((done, fail) => {
                  res.on('data', (d: Buffer) => chunks.push(d))
                  res.on('end', () => (res.complete ? done(Buffer.concat(chunks)) : fail(new Error('incomplete'))))
                  res.on('error', fail)
                  res.on('aborted', () => fail(new Error('aborted')))
                  res.resume()
                }),
            })
          })
          res.on('error', reject)
        })
        req.on('error', reject)
      })
    },
    async close() {
      await n.close()
      await origin.close()
      await fsp.rm(n.dir, { recursive: true, force: true })
    },
  }
  return h
}

export type Harness = Awaited<ReturnType<typeof startHarness>>

/** Waits until `cond` holds, polling. */
export async function until(cond: () => boolean, timeoutMs = 15000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

/** Reads a fetch body; resolves with the bytes or rejects if the stream was cut. */
export async function readBody(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer())
}
