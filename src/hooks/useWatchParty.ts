import * as React from 'react'
import type { ChatMessage, Member, ReactionEvent, SyncControlEvent } from '@/lib/types'
import { syncWsCandidates } from '@/lib/syncServer'

export type WsStatus = 'off' | 'connecting' | 'connected' | 'disconnected'

interface ServerMsg {
  type: string
  [k: string]: unknown
}

export interface WatchParty {
  status: WsStatus
  members: Member[]
  myId: string | null
  isHost: boolean
  controlMode: 'host' | 'anyone'
  chat: ChatMessage[]
  reactions: ReactionEvent[]
  /** Latest remote control/heartbeat event (consume + clear via ref in App) */
  remoteEventRef: React.MutableRefObject<SyncControlEvent | null>
  /** Set by App; called for every remote sync event */
  onRemoteSync: React.MutableRefObject<((ev: SyncControlEvent) => void) | null>
  sendControl: (partial: Partial<SyncControlEvent> & { type: 'play' | 'pause' | 'seek' | 'rate' | 'sync' }) => void
  sendChat: (text: string) => void
  sendReaction: (emoji: string) => void
  setControlMode: (mode: 'host' | 'anyone') => void
  /** Round-trip latency estimate in ms (for drift compensation) */
  latencyMs: number
  canControl: boolean
}

/**
 * WebSocket watch-party client.
 * Connects to same-origin /ws (dev: Rsbuild proxies to :3001; prod: server serves both).
 * If the server is unreachable this stays 'disconnected' and the app still plays solo.
 */
export function useWatchParty(room: string | null, name: string, enabled: boolean): WatchParty {
  const wsRef = React.useRef<WebSocket | null>(null)
  const reconnectRef = React.useRef<number | undefined>(undefined)
  const pingRef = React.useRef<number | undefined>(undefined)
  const remoteEventRef = React.useRef<SyncControlEvent | null>(null)
  const onRemoteSync = React.useRef<((ev: SyncControlEvent) => void) | null>(null)
  const chatIdRef = React.useRef(0)

  const [status, setStatus] = React.useState<WsStatus>('off')
  const [members, setMembers] = React.useState<Member[]>([])
  const [myId, setMyId] = React.useState<string | null>(null)
  const [isHost, setIsHost] = React.useState(false)
  const [controlMode, setControlModeState] = React.useState<'host' | 'anyone'>('host')
  const [chat, setChat] = React.useState<ChatMessage[]>([])
  const [reactions, setReactions] = React.useState<ReactionEvent[]>([])
  const [latencyMs, setLatencyMs] = React.useState(0)

  React.useEffect(() => {
    if (!enabled || !room) { setStatus('off'); return }
    let closed = false
    let attempt = 0
    // Try each candidate sync URL in order (explicit config = one; otherwise
    // derived shareware-sync subdomain, then same-origin) until one opens.
    const candidates = syncWsCandidates(room, name || 'Guest')
    let candidateIdx = 0
    let opened = false

    const connect = () => {
      if (closed) return
      setStatus(attempt === 0 ? 'connecting' : 'disconnected')
      const url = candidates[candidateIdx]
      opened = false
      const ws = new WebSocket(url)
      wsRef.current = ws

      ws.onopen = () => {
        opened = true
        attempt = 0
        setStatus('connected')
        window.clearInterval(pingRef.current)
        pingRef.current = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping', t: Date.now() }))
        }, 5000)
      }
      ws.onmessage = (ev) => {
        let msg: ServerMsg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        switch (msg.type) {
          case 'welcome':
          case 'presence': {
            if (typeof msg.id === 'string') setMyId(msg.id)
            if (typeof msg.isHost === 'boolean') setIsHost(msg.isHost)
            if (msg.controlMode === 'host' || msg.controlMode === 'anyone') setControlModeState(msg.controlMode)
            if (Array.isArray(msg.members)) setMembers(msg.members as Member[])
            break
          }
          case 'pong': {
            if (typeof msg.t === 'number') setLatencyMs(Math.max(0, Date.now() - msg.t))
            break
          }
          case 'sync': {
            const control = msg.event as SyncControlEvent
            if (control) {
              remoteEventRef.current = control
              onRemoteSync.current?.(control)
            }
            break
          }
          case 'state': {
            const control = msg.event as SyncControlEvent | null
            if (control) { remoteEventRef.current = control; onRemoteSync.current?.(control) }
            break
          }
          case 'chat': {
            const m = msg.message as ChatMessage
            if (m) setChat((c) => [...c.slice(-199), m])
            break
          }
          case 'reaction': {
            const r = msg.reaction as ReactionEvent
            if (r) {
              setReactions((arr) => [...arr.slice(-11), r])
              window.setTimeout(() => setReactions((arr) => arr.filter((x) => x.id !== r.id)), 2600)
            }
            break
          }
          case 'host': {
            if (typeof msg.hostId === 'string' && myId) setIsHost(msg.hostId === myId)
            break
          }
        }
      }
      ws.onclose = () => {
        window.clearInterval(pingRef.current)
        if (closed) return
        // Never opened: fall through to the next candidate sync URL quickly.
        if (!opened && candidateIdx < candidates.length - 1) {
          candidateIdx += 1
          reconnectRef.current = window.setTimeout(connect, 300)
          return
        }
        setStatus('disconnected')
        setMembers([]); setMyId(null); setIsHost(false)
        attempt += 1
        const delay = Math.min(8000, 600 * 2 ** Math.min(attempt, 4))
        reconnectRef.current = window.setTimeout(connect, delay)
      }
      ws.onerror = () => { try { ws.close() } catch { /* noop */ } }
    }
    connect()
    return () => {
      closed = true
      window.clearTimeout(reconnectRef.current)
      window.clearInterval(pingRef.current)
      try { wsRef.current?.close() } catch { /* noop */ }
      wsRef.current = null
    }
    // myId intentionally not a dep: ws identity changes are handled via presence messages
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room, name, enabled])

  const sendRaw = React.useCallback((obj: unknown) => {
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj))
  }, [])

  const canControl = controlMode === 'anyone' || isHost || members.length <= 1

  const sendControl = React.useCallback<WatchParty['sendControl']>((partial) => {
    sendRaw({ type: 'sync-control', event: partial })
  }, [sendRaw])

  const sendChat = React.useCallback((text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    // Optimistic local echo (server broadcasts to everyone else; also echoes? server excludes sender)
    const local: ChatMessage = { id: `local-${++chatIdRef.current}-${Date.now()}`, name: name || 'You', text: trimmed.slice(0, 500), ts: Date.now() }
    setChat((c) => [...c.slice(-199), local])
    sendRaw({ type: 'chat', text: trimmed.slice(0, 500) })
  }, [sendRaw, name])

  const sendReaction = React.useCallback((emoji: string) => {
    const r: ReactionEvent = { emoji, name: name || 'Guest', id: `local-r-${Date.now()}-${Math.random()}` }
    setReactions((arr) => [...arr.slice(-11), r])
    window.setTimeout(() => setReactions((arr) => arr.filter((x) => x.id !== r.id)), 2600)
    sendRaw({ type: 'reaction', emoji })
  }, [sendRaw, name])

  const setControlMode = React.useCallback((mode: 'host' | 'anyone') => {
    setControlModeState(mode)
    sendRaw({ type: 'set-control', mode })
  }, [sendRaw])

  return {
    status, members, myId, isHost, controlMode, chat, reactions,
    remoteEventRef, onRemoteSync, sendControl, sendChat, sendReaction,
    setControlMode, latencyMs, canControl,
  }
}
