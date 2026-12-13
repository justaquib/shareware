export type SyncEventType = 'play' | 'pause' | 'seek' | 'rate' | 'sync'

export interface SyncControlEvent {
  type?: SyncEventType
  time: number
  playing: boolean
  rate: number
  /** ms epoch stamped by the server when relaying (shared clock reference) */
  at: number
  from?: string
  fromName?: string
}

export interface ChatMessage {
  id: string
  name: string
  text: string
  ts: number
  system?: boolean
}

export interface Member {
  id: string
  name: string
  color: string
  isHost: boolean
}

export interface ReactionEvent {
  emoji: string
  name: string
  id: string
}
