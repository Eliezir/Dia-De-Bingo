import { DurableObject } from 'cloudflare:workers'

export interface Env {
  BINGO_ROOM: DurableObjectNamespace<BingoRoom>
  ALLOWED_ORIGINS?: string
}

type PresenceData = Record<string, unknown>

interface Attachment {
  id: string
  key?: string
  data?: PresenceData
}

type ClientMessage =
  | { type: 'track'; key: string; data?: PresenceData }
  | { type: 'untrack' }
  | { type: 'broadcast'; event: string; payload?: unknown; ref?: string; self?: boolean }

const MAX_MESSAGE_BYTES = 32 * 1024
const EVENT_NAME = /^[a-z][a-z0-9:_-]{0,63}$/
const ROOM_CODE = /^[A-Za-z0-9_-]{1,32}$/
const RATE_LIMIT_PER_SECOND = 30

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function isOriginAllowed(origin: string | null, allowed: string | undefined) {
  if (!allowed || allowed.trim() === '*') return true
  if (!origin) return false
  let hostname: string
  try {
    hostname = new URL(origin).hostname
  } catch {
    return false
  }
  return allowed
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
    .some((o) => o === origin || (o.startsWith('*.') && hostname.endsWith(o.slice(1))))
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === '/health') return json({ ok: true })

    const match = url.pathname.match(/^\/rooms\/([^/]+)\/ws$/)
    if (!match) return json({ error: 'Not found' }, 404)

    const code = decodeURIComponent(match[1])
    if (!ROOM_CODE.test(code)) return json({ error: 'Invalid room code' }, 400)

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return json({ error: 'Expected WebSocket upgrade' }, 426)
    }

    if (!isOriginAllowed(request.headers.get('Origin'), env.ALLOWED_ORIGINS)) {
      return json({ error: 'Origin not allowed' }, 403)
    }

    const stub = env.BINGO_ROOM.getByName(code.toUpperCase())
    return stub.fetch(request)
  },
} satisfies ExportedHandler<Env>

export class BingoRoom extends DurableObject<Env> {
  private rate = new Map<string, { windowStart: number; count: number }>()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'),
    )
  }

  async fetch(): Promise<Response> {
    const { 0: client, 1: server } = new WebSocketPair()
    const attachment: Attachment = { id: crypto.randomUUID() }
    this.ctx.acceptWebSocket(server)
    server.serializeAttachment(attachment)

    this.send(server, { type: 'welcome', id: attachment.id })
    this.send(server, { type: 'presence:sync', members: this.members() })

    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE_BYTES) {
      this.send(ws, { type: 'error', message: 'Message too large or not text' })
      return
    }

    const attachment = ws.deserializeAttachment() as Attachment
    if (!this.allow(attachment.id)) {
      this.send(ws, { type: 'error', message: 'Rate limit exceeded' })
      return
    }

    let msg: ClientMessage
    try {
      msg = JSON.parse(raw)
    } catch {
      this.send(ws, { type: 'error', message: 'Invalid JSON' })
      return
    }

    switch (msg?.type) {
      case 'track':
        return this.track(ws, attachment, msg)
      case 'untrack':
        return this.untrack(ws, attachment)
      case 'broadcast':
        return this.broadcast(ws, msg)
      default:
        this.send(ws, { type: 'error', message: 'Unknown message type' })
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    this.handleGone(ws)
    try {
      ws.close(code, reason)
    } catch {}
  }

  async webSocketError(ws: WebSocket) {
    this.handleGone(ws)
  }

  private track(ws: WebSocket, attachment: Attachment, msg: Extract<ClientMessage, { type: 'track' }>) {
    if (typeof msg.key !== 'string' || !msg.key || msg.key.length > 64) {
      this.send(ws, { type: 'error', message: 'Invalid presence key' })
      return
    }
    const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data : {}

    const previousKey = attachment.key
    const keyWasOnline = this.isKeyOnline(msg.key, ws)

    ws.serializeAttachment({ ...attachment, key: msg.key, data } satisfies Attachment)

    if (previousKey && previousKey !== msg.key && !this.isKeyOnline(previousKey, ws)) {
      this.broadcastAll({ type: 'presence:leave', member: { ...attachment.data, key: previousKey } }, ws)
    }
    if (!keyWasOnline && previousKey !== msg.key) {
      this.broadcastAll({ type: 'presence:join', member: { ...data, key: msg.key } }, ws)
    }
    this.broadcastAll({ type: 'presence:sync', members: this.members() })
  }

  private untrack(ws: WebSocket, attachment: Attachment) {
    if (!attachment.key) return
    ws.serializeAttachment({ id: attachment.id } satisfies Attachment)
    if (!this.isKeyOnline(attachment.key, ws)) {
      this.broadcastAll({ type: 'presence:leave', member: { ...attachment.data, key: attachment.key } }, ws)
    }
    this.broadcastAll({ type: 'presence:sync', members: this.members() })
  }

  private broadcast(ws: WebSocket, msg: Extract<ClientMessage, { type: 'broadcast' }>) {
    if (typeof msg.event !== 'string' || !EVENT_NAME.test(msg.event)) {
      this.send(ws, { type: 'error', message: 'Invalid event name', ref: msg.ref })
      return
    }
    this.broadcastAll(
      { type: 'broadcast', event: msg.event, payload: msg.payload ?? null },
      msg.self ? undefined : ws,
    )
    if (msg.ref) this.send(ws, { type: 'ack', ref: msg.ref })
  }

  private handleGone(ws: WebSocket) {
    const attachment = ws.deserializeAttachment() as Attachment | null
    if (!attachment) return
    this.rate.delete(attachment.id)
    if (!attachment.key) return
    if (!this.isKeyOnline(attachment.key, ws)) {
      this.broadcastAll({ type: 'presence:leave', member: { ...attachment.data, key: attachment.key } }, ws)
    }
    this.broadcastAll({ type: 'presence:sync', members: this.members(ws) }, ws)
  }

  private openSockets(exclude?: WebSocket) {
    return this.ctx.getWebSockets().filter((s) => s !== exclude && s.readyState === WebSocket.OPEN)
  }

  private isKeyOnline(key: string, exclude?: WebSocket) {
    return this.openSockets(exclude).some((s) => (s.deserializeAttachment() as Attachment | null)?.key === key)
  }

  private members(exclude?: WebSocket) {
    const byKey = new Map<string, PresenceData & { key: string }>()
    for (const s of this.openSockets(exclude)) {
      const a = s.deserializeAttachment() as Attachment | null
      if (a?.key) byKey.set(a.key, { ...a.data, key: a.key })
    }
    return [...byKey.values()]
  }

  private allow(id: string) {
    const now = Date.now()
    const entry = this.rate.get(id)
    if (!entry || now - entry.windowStart >= 1000) {
      this.rate.set(id, { windowStart: now, count: 1 })
      return true
    }
    entry.count++
    return entry.count <= RATE_LIMIT_PER_SECOND
  }

  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg))
    } catch {}
  }

  private broadcastAll(msg: unknown, exclude?: WebSocket) {
    const data = JSON.stringify(msg)
    for (const s of this.openSockets(exclude)) {
      try {
        s.send(data)
      } catch {}
    }
  }
}
