import * as React from 'react'
import {
  ENV_CLIENT_ID, requestAccessToken, revokeAccessToken, type AccessToken,
} from '@/lib/googleDrive'

const TOKEN_KEY = 'shareware:gdrive:token'
const CLIENT_ID_KEY = 'shareware:googleClientId'

function readStoredToken(): AccessToken | null {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as AccessToken
    if (parsed?.value && parsed.expiresAt > Date.now() + 30_000) return parsed
    sessionStorage.removeItem(TOKEN_KEY)
    return null
  } catch { return null }
}

export interface GoogleDriveState {
  /** Effective client id: PUBLIC_GOOGLE_CLIENT_ID env, else user-saved value */
  clientId: string
  clientIdFromEnv: boolean
  setClientId: (id: string) => void
  token: AccessToken | null
  connected: boolean
  connecting: boolean
  error: string | null
  needsSetup: boolean
  connect: () => Promise<void>
  disconnect: () => void
}

export function useGoogleDrive(): GoogleDriveState {
  const [storedClientId, setStoredClientId] = React.useState(() => localStorage.getItem(CLIENT_ID_KEY) || '')
  const clientId = ENV_CLIENT_ID || storedClientId
  const [token, setToken] = React.useState<AccessToken | null>(readStoredToken)
  const [connecting, setConnecting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  const connected = Boolean(token && token.expiresAt > Date.now() + 30_000)

  // Drop the token the moment it expires so the UI never uses a dead one.
  React.useEffect(() => {
    if (!token) return
    const ms = Math.max(0, token.expiresAt - Date.now())
    const t = window.setTimeout(() => {
      setToken(null)
      sessionStorage.removeItem(TOKEN_KEY)
    }, ms)
    return () => window.clearTimeout(t)
  }, [token])

  const setClientId = React.useCallback((id: string) => {
    const clean = id.trim()
    setStoredClientId(clean)
    if (clean) localStorage.setItem(CLIENT_ID_KEY, clean)
    else localStorage.removeItem(CLIENT_ID_KEY)
    setError(null)
  }, [])

  const connect = React.useCallback(async () => {
    if (!clientId) {
      setError('setup-required')
      return
    }
    setConnecting(true)
    setError(null)
    try {
      const fresh = await requestAccessToken(clientId)
      setToken(fresh)
      sessionStorage.setItem(TOKEN_KEY, JSON.stringify(fresh))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not connect to Google Drive.')
    } finally {
      setConnecting(false)
    }
  }, [clientId])

  const disconnect = React.useCallback(() => {
    setToken((cur) => { if (cur) revokeAccessToken(cur.value); return null })
    sessionStorage.removeItem(TOKEN_KEY)
    setError(null)
  }, [])

  return {
    clientId,
    clientIdFromEnv: Boolean(ENV_CLIENT_ID),
    setClientId,
    token: connected ? token : null,
    connected,
    connecting,
    error,
    needsSetup: !clientId,
    connect,
    disconnect,
  }
}
