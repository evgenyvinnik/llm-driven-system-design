/**
 * HTTP client for the origin. Uses node:http directly so a fill can see
 * exactly what arrived: the declared Content-Length, the ETag and content
 * hash headers, and a connection that closes early. Every call has a time to
 * first byte limit and an idle limit.
 * @module node/origin-client
 */
import http, { type IncomingMessage } from 'node:http'
import { isManifest, type Manifest } from '../shared/manifest.js'

export interface OriginClientOptions {
  baseUrl: string
  token: string
  timeoutMs: number
  idleMs: number
}

export class OriginError extends Error {
  constructor(
    message: string,
    public kind: 'unreachable' | 'timeout' | 'status' | 'protocol',
    public status = 0,
  ) {
    super(message)
  }
}

export function stripEtag(value: string | undefined): string {
  return (value ?? '').trim().replace(/^W\//, '').replace(/^"|"$/g, '')
}

export class OriginClient {
  constructor(private opts: OriginClientOptions) {}

  /** GET an object, conditionally. Resolves once headers arrive; the body is the caller's to consume. */
  get(key: string, ifNoneMatch?: string): Promise<IncomingMessage> {
    const url = new URL(`/objects/${key.split('/').map(encodeURIComponent).join('/')}`, this.opts.baseUrl)
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = { authorization: `Bearer ${this.opts.token}` }
      if (ifNoneMatch) headers['if-none-match'] = `"${ifNoneMatch}"`
      const req = http.request(url, { method: 'GET', headers, agent: false })
      let settled = false
      const firstByte = setTimeout(() => {
        if (settled) return
        settled = true
        req.destroy()
        reject(new OriginError(`origin did not answer within ${this.opts.timeoutMs} ms`, 'timeout'))
      }, this.opts.timeoutMs)
      req.setTimeout(this.opts.idleMs, () => req.destroy(new OriginError(`origin idle for ${this.opts.idleMs} ms`, 'timeout')))
      req.on('response', (res) => {
        clearTimeout(firstByte)
        if (settled) {
          res.destroy()
          return
        }
        settled = true
        resolve(res)
      })
      req.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(firstByte)
        if (settled) return
        settled = true
        reject(new OriginError(`origin unreachable: ${err.code ?? err.message ?? 'connection failed'}`, 'unreachable'))
      })
      req.end()
    })
  }

  async manifest(sha256: string): Promise<Manifest | null> {
    try {
      const res = await fetch(new URL(`/manifests/${sha256}`, this.opts.baseUrl), {
        headers: { authorization: `Bearer ${this.opts.token}` },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      })
      if (!res.ok) return null
      const body = (await res.json()) as unknown
      return isManifest(body) ? body : null
    } catch {
      return null
    }
  }
}
