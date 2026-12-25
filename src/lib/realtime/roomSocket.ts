export type PresenceMember = { key: string } & Record<string, any>

export type SocketStatus = 'connecting' | 'open' | 'closed'

type ServerMessage =
  | { type: 'welcome'; id: string }
  | { type: 'presence:sync'; members: PresenceMember[] }
  | { type: 'presence:join'; member: PresenceMember }
  | { type: 'presence:leave'; member: PresenceMember }
  | { type: 'broadcast'; event: string; payload: unknown }
  | { type: 'ack'; ref: string }
  | { type: 'error'; message: string; ref?: string }
  | { type: 'pong' }

export type PresenceEvent =
  | { type: 'sync'; members: PresenceMember[] }
  | { type: 'join'; member: PresenceMember }
  | { type: 'leave'; member: PresenceMember }

const WS_URL = (import.meta.env.VITE_WS_URL as string | undefined) ?? 'ws://localhost:8787'
const HEARTBEAT_MS = 25_000
const PONG_TIMEOUT_MS = 10_000
const ACK_TIMEOUT_MS = 4_000
const MAX_BACKOFF_MS = 10_000
const IDLE_CLOSE_MS = 3_000

export class RoomSocket {
  status: SocketStatus = 'closed'
  members: PresenceMember[] = []

  private ws: WebSocket | null = null
  private attempts = 0
  private everOpened = false
  private disposed = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private tracked: { key: string; data: Record<string, unknown> } | null = null
  private queue: string[] = []
  private refCounter = 0
  private pendingAcks = new Map<string, { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private eventListeners = new Map<string, Set<(payload: any) => void>>()
  private presenceListeners = new Set<(e: PresenceEvent) => void>()
  private statusListeners = new Set<(status: SocketStatus, reconnected: boolean) => void>()

  constructor(readonly code: string) {}

  connect() {
    if (this.disposed || this.ws) return
    this.setStatus('connecting')
    const ws = new WebSocket(`${WS_URL.replace(/\/$/, '')}/rooms/${encodeURIComponent(this.code)}/ws`)
    this.ws = ws

    ws.onopen = () => {
      const reconnected = this.everOpened
      this.attempts = 0
      this.everOpened = true
      if (this.tracked) this.raw({ type: 'track', ...this.tracked })
      for (const msg of this.queue.splice(0)) ws.send(msg)
      this.startHeartbeat()
      this.setStatus('open', reconnected)
    }

    ws.onmessage = (e) => {
      let msg: ServerMessage
      try {
        msg = JSON.parse(typeof e.data === 'string' ? e.data : '')
      } catch {
        return
      }
      this.handle(msg)
    }

    ws.onclose = () => {
      if (this.ws !== ws) return
      this.ws = null
      this.stopHeartbeat()
      this.setStatus('closed')
      this.scheduleReconnect()
    }

    ws.onerror = () => {
      ws.close()
    }
  }

  dispose() {
    this.disposed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.stopHeartbeat()
    for (const [, p] of this.pendingAcks) {
      clearTimeout(p.timer)
      p.resolve()
    }
    this.pendingAcks.clear()
    const ws = this.ws
    this.ws = null
    ws?.close(1000, 'bye')
    this.setStatus('closed')
  }

  reconnectNow() {
    if (this.disposed || this.ws) return
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.connect()
  }

  track(key: string, data: Record<string, unknown>) {
    this.tracked = { key, data }
    if (this.status === 'open') this.raw({ type: 'track', key, data })
  }

  untrack() {
    if (!this.tracked) return
    this.tracked = null
    if (this.status === 'open') this.raw({ type: 'untrack' })
  }

  /** Sends an event to everyone else in the room. Resolves once the server has relayed it (or after a timeout). */
  broadcast(event: string, payload: unknown, opts: { self?: boolean } = {}): Promise<void> {
    const ref = `${Date.now().toString(36)}-${++this.refCounter}`
    const msg = JSON.stringify({ type: 'broadcast', event, payload, ref, self: opts.self })
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(ref)
        reject(new Error('Realtime server did not confirm the event in time'))
      }, ACK_TIMEOUT_MS)
      this.pendingAcks.set(ref, { resolve, reject, timer })
      if (this.status === 'open' && this.ws) this.ws.send(msg)
      else {
        this.queue.push(msg)
        this.connect()
      }
    })
  }

  on(event: string, listener: (payload: any) => void) {
    let set = this.eventListeners.get(event)
    if (!set) this.eventListeners.set(event, (set = new Set()))
    set.add(listener)
    return () => set!.delete(listener)
  }

  onPresence(listener: (e: PresenceEvent) => void) {
    this.presenceListeners.add(listener)
    return () => this.presenceListeners.delete(listener)
  }

  onStatus(listener: (status: SocketStatus, reconnected: boolean) => void) {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  private handle(msg: ServerMessage) {
    switch (msg.type) {
      case 'pong':
        if (this.pongTimer) clearTimeout(this.pongTimer)
        this.pongTimer = null
        return
      case 'ack': {
        const p = this.pendingAcks.get(msg.ref)
        if (p) {
          clearTimeout(p.timer)
          this.pendingAcks.delete(msg.ref)
          p.resolve()
        }
        return
      }
      case 'error': {
        if (msg.ref) {
          const p = this.pendingAcks.get(msg.ref)
          if (p) {
            clearTimeout(p.timer)
            this.pendingAcks.delete(msg.ref)
            p.reject(new Error(msg.message))
          }
        }
        return
      }
      case 'presence:sync':
        this.members = msg.members
        this.emitPresence({ type: 'sync', members: msg.members })
        return
      case 'presence:join':
        this.emitPresence({ type: 'join', member: msg.member })
        return
      case 'presence:leave':
        this.emitPresence({ type: 'leave', member: msg.member })
        return
      case 'broadcast':
        this.eventListeners.get(msg.event)?.forEach((l) => l(msg.payload))
        return
    }
  }

  private emitPresence(e: PresenceEvent) {
    this.presenceListeners.forEach((l) => l(e))
  }

  private setStatus(status: SocketStatus, reconnected = false) {
    this.status = status
    this.statusListeners.forEach((l) => l(status, reconnected))
  }

  private raw(msg: unknown) {
    this.ws?.send(JSON.stringify(msg))
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer) return
    const delay = Math.min(MAX_BACKOFF_MS, 500 * 2 ** this.attempts) * (0.75 + Math.random() * 0.5)
    this.attempts++
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return
      this.ws.send('{"type":"ping"}')
      if (this.pongTimer) return
      this.pongTimer = setTimeout(() => {
        this.pongTimer = null
        this.ws?.close()
      }, PONG_TIMEOUT_MS)
    }, HEARTBEAT_MS)
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    if (this.pongTimer) clearTimeout(this.pongTimer)
    this.heartbeatTimer = null
    this.pongTimer = null
  }
}

const sockets = new Map<string, { socket: RoomSocket; refs: number; idleTimer: ReturnType<typeof setTimeout> | null }>()
let wakeListenersInstalled = false

function installWakeListeners() {
  if (wakeListenersInstalled || typeof window === 'undefined') return
  wakeListenersInstalled = true
  const wake = () => sockets.forEach(({ socket }) => socket.reconnectNow())
  window.addEventListener('online', wake)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wake()
  })
}

/** Gets the shared socket for a room and keeps it open until every acquirer has released it. */
export function acquireRoomSocket(code: string): RoomSocket {
  installWakeListeners()
  let entry = sockets.get(code)
  if (!entry) {
    entry = { socket: new RoomSocket(code), refs: 0, idleTimer: null }
    sockets.set(code, entry)
  }
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = null
  entry.refs++
  entry.socket.connect()
  return entry.socket
}

export function releaseRoomSocket(code: string) {
  const entry = sockets.get(code)
  if (!entry) return
  entry.refs = Math.max(0, entry.refs - 1)
  if (entry.refs > 0 || entry.idleTimer) return
  entry.idleTimer = setTimeout(() => {
    if (entry.refs > 0) return
    entry.socket.dispose()
    sockets.delete(code)
  }, IDLE_CLOSE_MS)
}

/** Sends one event to a room from anywhere (event handlers, mutations). */
export async function publishRoomEvent(code: string, event: string, payload: unknown, opts?: { self?: boolean }) {
  const socket = acquireRoomSocket(code)
  try {
    await socket.broadcast(event, payload, opts)
  } finally {
    releaseRoomSocket(code)
  }
}

export const RoomEvents = {
  roomUpdated: 'room:updated',
  playerUpdated: 'player:updated',
  bingoClaim: 'bingo-claim',
  bingoResult: 'bingo-result',
} as const
