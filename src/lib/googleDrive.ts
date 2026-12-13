import { formatTime } from '@/lib/drive'

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly'
const GIS_SRC = 'https://accounts.google.com/gsi/client'
const API_BASE = 'https://www.googleapis.com/drive/v3'

export const ENV_CLIENT_ID: string =
  ((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.PUBLIC_GOOGLE_CLIENT_ID as string | undefined) || ''

export interface DriveFileItem {
  id: string
  name: string
  mimeType: string
  size?: string
  modifiedTime?: string
  thumbnailLink?: string
  webViewLink?: string
  videoMediaMetadata?: { durationMillis?: string; width?: number; height?: number }
}

export const isFolder = (f: DriveFileItem) => f.mimeType === 'application/vnd.google-apps.folder'
export const isVideo = (f: DriveFileItem) => f.mimeType.startsWith('video/')

export function formatBytes(size?: string): string {
  const n = Number(size)
  if (!Number.isFinite(n) || n <= 0) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function formatDurationMillis(ms?: string): string {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  return formatTime(n / 1000)
}

export function formatModified(iso?: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

/** Larger thumbnail variant (Drive thumbnailLink is usually sz=s220). */
export function bigThumbnail(file: DriveFileItem, width = 640): string | undefined {
  if (file.thumbnailLink) return file.thumbnailLink.replace(/=s\d+$/, `=s${width}`)
  return undefined
}

// ---------------------------------------------------------------------------
// Google Identity Services (OAuth2 token flow — no client secret needed)
// ---------------------------------------------------------------------------
interface TokenResponse {
  access_token?: string
  expires_in?: number
  error?: string
  error_description?: string
}
interface TokenClient {
  requestAccessToken: (opts?: { prompt?: string }) => void
}
interface GoogleOAuth2 {
  initTokenClient: (cfg: {
    client_id: string
    scope: string
    callback: (resp: TokenResponse) => void
    error_callback?: (err: { type?: string }) => void
  }) => TokenClient
  revoke: (token: string, done?: () => void) => void
}
declare global {
  interface Window {
    google?: { accounts: { oauth2: GoogleOAuth2 } }
  }
}

let gisPromise: Promise<void> | null = null
export function loadGisScript(): Promise<void> {
  if (window.google?.accounts?.oauth2) return Promise.resolve()
  if (gisPromise) return gisPromise
  gisPromise = new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = GIS_SRC
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => { gisPromise = null; reject(new Error('Could not load Google sign-in. Check your connection and try again.')) }
    document.head.appendChild(script)
  })
  return gisPromise
}

export interface AccessToken { value: string; expiresAt: number }

function requestTokenOnce(clientId: string, prompt: string): Promise<AccessToken> {
  return new Promise((resolve, reject) => {
    const oauth2 = window.google?.accounts?.oauth2
    if (!oauth2) { reject(new Error('Google sign-in is not loaded yet.')); return }
    let settled = false
    const client = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_SCOPE,
      callback: (resp) => {
        if (settled) return
        settled = true
        if (resp.access_token) {
          resolve({ value: resp.access_token, expiresAt: Date.now() + (resp.expires_in ? resp.expires_in * 1000 : 3600_000) })
        } else {
          reject(new Error(resp.error_description || resp.error || 'Google sign-in was cancelled.'))
        }
      },
      error_callback: (err) => {
        if (settled) return
        settled = true
        reject(new Error(err?.type ? `Google sign-in failed (${err.type})` : 'Google sign-in failed.'))
      },
    })
    client.requestAccessToken(prompt ? { prompt } : undefined)
  })
}

/** Interactive OAuth (account chooser / consent). Silent first, interactive fallback. */
export async function requestAccessToken(clientId: string): Promise<AccessToken> {
  await loadGisScript()
  try {
    return await requestTokenOnce(clientId, '')
  } catch {
    return requestTokenOnce(clientId, 'select_account consent')
  }
}

export function revokeAccessToken(token: string): void {
  try { window.google?.accounts?.oauth2?.revoke(token, () => {}) } catch { /* best effort */ }
}

// ---------------------------------------------------------------------------
// Drive API v3 listing
// ---------------------------------------------------------------------------
export class DriveApiError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const FIELDS = 'nextPageToken,files(id,name,mimeType,size,modifiedTime,thumbnailLink,webViewLink,videoMediaMetadata(durationMillis,width,height))'

function escapeQueryValue(s: string): string {
  return s.replace(/'/g, "\\'")
}

export interface ListOptions {
  folderId?: string
  search?: string
  pageToken?: string
  pageSize?: number
  videosOnly?: boolean
}

export async function listDriveFiles(token: string, opts: ListOptions = {}): Promise<{ files: DriveFileItem[]; nextPageToken?: string }> {
  const { folderId = 'root', search, pageToken, pageSize = 50, videosOnly = false } = opts
  const qParts: string[] = ['trashed = false']
  if (search?.trim()) {
    qParts.push(`name contains '${escapeQueryValue(search.trim())}'`)
    qParts.push(videosOnly ? `mimeType contains 'video/'` : `(mimeType contains 'video/' or mimeType = 'application/vnd.google-apps.folder')`)
  } else {
    qParts.push(`'${folderId}' in parents`)
    qParts.push(videosOnly ? `mimeType contains 'video/'` : `(mimeType contains 'video/' or mimeType = 'application/vnd.google-apps.folder')`)
  }
  const params = new URLSearchParams({
    q: qParts.join(' and '),
    fields: FIELDS,
    pageSize: String(Math.min(100, Math.max(1, pageSize))),
    orderBy: search?.trim() || videosOnly ? 'modifiedTime desc' : 'name asc',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  })
  if (pageToken) params.set('pageToken', pageToken)

  const res = await fetch(`${API_BASE}/files?${params.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    let msg = `Drive API error (${res.status})`
    try {
      const body = await res.json() as { error?: { message?: string } }
      if (body.error?.message) msg = body.error.message
    } catch { /* keep default */ }
    throw new DriveApiError(res.status, msg)
  }
  const body = await res.json() as { files?: DriveFileItem[]; nextPageToken?: string }
  const files = body.files ?? []
  // Browse view: folders first, then videos; search/recent keeps API order (recent first).
  const sorted = search?.trim() || videosOnly ? files : [...files].sort((a, b) => {
    const fa = isFolder(a) ? 0 : 1
    const fb = isFolder(b) ? 0 : 1
    return fa - fb || a.name.localeCompare(b.name)
  })
  return { files: sorted, nextPageToken: body.nextPageToken }
}

export async function fetchRecentVideos(token: string, pageSize = 8): Promise<DriveFileItem[]> {
  const { files } = await listDriveFiles(token, { videosOnly: true, pageSize })
  // Recent-first for the home strip (browse order here is by query at root; re-sort by modified)
  return [...files].sort((a, b) => new Date(b.modifiedTime ?? 0).getTime() - new Date(a.modifiedTime ?? 0).getTime())
}
