import { afterEach, describe, expect, it } from 'vitest'
import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { RingRouter } from './router.js'
import { verifyIdentity } from '../../shared/identity.js'
import { config } from '../../shared/config.js'

const servers: http.Server[] = []
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
})

async function fakeNode(id: string): Promise<string> {
  const app = express()
  app.get('/files/:ns/*', (req, res) => {
    const who = verifyIdentity(req.header('x-fc-identity'), config.identitySecret)
    res.setHeader('x-cache-node', id)
    res.json({ node: id, user: who?.username ?? null, range: req.header('range') ?? null })
  })
  const s = app.listen(0, '127.0.0.1')
  await new Promise<void>((r) => s.once('listening', () => r()))
  servers.push(s)
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

async function deadUrl(): Promise<string> {
  const s = http.createServer().listen(0, '127.0.0.1')
  await new Promise<void>((r) => s.once('listening', () => r()))
  const url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`
  await new Promise<void>((r) => s.close(() => r()))
  return url
}

async function viaRouter(router: RingRouter, path: string) {
  const app = express()
  app.get('/f/:ns/*', (req, res) => void router.proxy(req, res, { userId: 'u1', username: 'alice', tenant: 'tenant-a', role: 'member' }, req.params.ns, (req.params as Record<string, string>)[0]))
  const s = app.listen(0, '127.0.0.1')
  await new Promise<void>((r) => s.once('listening', () => r()))
  servers.push(s)
  const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/f/${path}`, { headers: { range: 'bytes=0-9' } })
  return { status: res.status, route: res.headers.get('x-cache-route'), body: (await res.json()) as { node: string; user: string; range: string } }
}

describe('RingRouter', () => {
  it('routes to the owner with a signed identity and forwards Range', async () => {
    const router = new RingRouter(null)
    router.setMembers([
      { id: 'node-1', url: await fakeNode('node-1') },
      { id: 'node-2', url: await fakeNode('node-2') },
    ])
    const owner = router.ring.owner('tenant-a/x.bin')!.id
    const r = await viaRouter(router, 'tenant-a/x.bin')
    expect(r.body).toEqual({ node: owner, user: 'alice', range: 'bytes=0-9' })
    expect(r.route).toBe(`${owner} (owner)`)
  })

  it('fails over to the deterministic successor when the owner refuses connections, then suspects it', async () => {
    const router = new RingRouter(null)
    const urls = { 'node-1': await fakeNode('node-1'), 'node-2': await fakeNode('node-2'), 'node-3': await fakeNode('node-3') }
    router.setMembers(Object.entries(urls).map(([id, url]) => ({ id, url })))
    const key = 'tenant-a/models/encoder.bin'
    const prefs = router.ring.preferenceList(key).map((m) => m.id)
    // The owner dies: its URL now refuses connections, but it is still in the ring (heartbeat not yet expired).
    const dead = await deadUrl()
    router.setMembers(Object.entries(urls).map(([id, url]) => ({ id, url: id === prefs[0] ? dead : url })))
    const r = await viaRouter(router, key)
    expect(r.status).toBe(200)
    expect(r.body.node).toBe(prefs[1])
    expect(r.route).toBe(`${prefs[1]} (failover from ${prefs[0]})`)
    expect(router.snapshot().nodes.find((n) => n.id === prefs[0])!.suspect).toBe(true)
    expect(router.route(key).map((m) => m.id)[0]).toBe(prefs[1])
  })
})
