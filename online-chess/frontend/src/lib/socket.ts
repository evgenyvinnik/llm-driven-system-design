/**
 * The browser's WebSocket to a gateway, with reconnect and backoff. The session
 * cookie identifies the user at upgrade; nothing here sends a user id. Pings from
 * the gateway are answered at once so it can measure round-trip time.
 */
export type ConnectionStatus = 'connecting' | 'open' | 'reconnecting' | 'closed'

interface Handlers {
  onMessage: (msg: { type: string } & Record<string, unknown>) => void
  onStatus: (status: ConnectionStatus, attempt: number) => void
  onOpen: () => void
}

export class GameSocket {
  private ws: WebSocket | null = null
  private closed = false
  private attempt = 0
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly path: string,
    private readonly handlers: Handlers,
  ) {}

  connect(): void {
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${this.path}`
    this.handlers.onStatus(this.attempt === 0 ? 'connecting' : 'reconnecting', this.attempt)
    const ws = new WebSocket(url)
    this.ws = ws
    ws.onopen = () => {
      this.attempt = 0
      this.handlers.onStatus('open', 0)
      this.handlers.onOpen()
    }
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data))
      if (msg.type === 'ping') this.send({ type: 'pong', t: msg.t })
      this.handlers.onMessage(msg)
    }
    ws.onclose = () => {
      if (this.ws !== ws) return
      if (this.closed) return this.handlers.onStatus('closed', 0)
      this.attempt++
      this.handlers.onStatus('reconnecting', this.attempt)
      const delay = Math.min(5_000, 300 * 2 ** (this.attempt - 1)) + Math.random() * 200
      this.timer = setTimeout(() => this.connect(), delay)
    }
  }

  send(msg: unknown): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false
    this.ws.send(JSON.stringify(msg))
    return true
  }

  close(): void {
    this.closed = true
    if (this.timer) clearTimeout(this.timer)
    this.ws?.close()
  }
}
