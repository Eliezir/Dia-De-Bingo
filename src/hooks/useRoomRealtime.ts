import { useEffect, useRef, useState } from 'react'
import {
  acquireRoomSocket,
  releaseRoomSocket,
  type PresenceMember,
  type RoomSocket,
  type SocketStatus,
} from '~/lib/realtime/roomSocket'

function useLatest<T>(value: T) {
  const ref = useRef(value)
  ref.current = value
  return ref
}

function useRoomSocketEffect(code: string | undefined, effect: (socket: RoomSocket) => void | (() => void), deps: unknown[]) {
  useEffect(() => {
    if (!code) return
    const socket = acquireRoomSocket(code)
    const cleanup = effect(socket)
    return () => {
      cleanup?.()
      releaseRoomSocket(code)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code, ...deps])
}

/** Runs `handler` for every `event` broadcast in the room. The handler always sees the latest props/state. */
export function useRoomEvent<T = any>(code: string | undefined, event: string, handler: (payload: T) => void) {
  const handlerRef = useLatest(handler)
  useRoomSocketEffect(code, (socket) => socket.on(event, (payload) => handlerRef.current(payload)), [event])
}

/** Runs `handler` after the socket reconnects, so screens can refetch anything they missed while offline. */
export function useRoomReconnect(code: string | undefined, handler: () => void) {
  const handlerRef = useLatest(handler)
  useRoomSocketEffect(
    code,
    (socket) =>
      socket.onStatus((status, reconnected) => {
        if (status === 'open' && reconnected) handlerRef.current()
      }),
    [],
  )
}

export function useRoomSocketStatus(code: string | undefined): SocketStatus {
  const [status, setStatus] = useState<SocketStatus>('connecting')
  useRoomSocketEffect(
    code,
    (socket) => {
      setStatus(socket.status)
      return socket.onStatus((s) => setStatus(s))
    },
    [],
  )
  return status
}

interface UsePresenceOptions {
  /** Who this tab is. Leave undefined to watch the room without appearing in it. */
  self?: { key: string; data: Record<string, unknown> }
  onJoin?: (member: PresenceMember) => void
  onLeave?: (member: PresenceMember) => void
}

/** Live list of everyone in the room, one entry per presence key. */
export function usePresence(code: string | undefined, { self, onJoin, onLeave }: UsePresenceOptions = {}) {
  const [members, setMembers] = useState<PresenceMember[]>([])
  const joinRef = useLatest(onJoin)
  const leaveRef = useLatest(onLeave)
  const selfKey = self?.key
  const selfData = self ? JSON.stringify(self.data) : undefined

  useRoomSocketEffect(
    code,
    (socket) => {
      setMembers(socket.members)
      return socket.onPresence((e) => {
        if (e.type === 'sync') setMembers(e.members)
        else if (e.type === 'join') joinRef.current?.(e.member)
        else leaveRef.current?.(e.member)
      })
    },
    [],
  )

  // Untrack only when the identity goes away, so a data change (e.g. a new avatar) updates in place instead of leave + join.
  useRoomSocketEffect(
    code,
    (socket) => {
      if (!selfKey) return
      return () => socket.untrack()
    },
    [selfKey],
  )

  useRoomSocketEffect(
    code,
    (socket) => {
      if (!selfKey || selfData === undefined) return
      socket.track(selfKey, JSON.parse(selfData))
    },
    [selfKey, selfData],
  )

  return members
}
