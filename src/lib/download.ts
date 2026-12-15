import { extractDriveFileId, driveDirectUrl, formatTime } from '@/lib/drive'

export type DownloadTarget =
  | { kind: 'drive'; fileId: string }
  | { kind: 'url'; url: string }
  | { kind: 'site'; url: string }

export type ClassifyResult =
  | { kind: 'drive'; fileId: string }
  | { kind: 'url'; url: string }
  | { kind: 'site'; url: string; host: string }
  | { kind: 'invalid' }

export interface SiteOption {
  id: string
  label: string
  ext: string
  size?: number
}

export interface DownloadInfo {
  type: 'file' | 'hls' | 'site'
  filename: string
  size?: number
  contentType?: string
  segments?: number
  durationSec?: number
  /** Site (YouTube etc.) fields */
  platform?: string
  title?: string
  thumbnail?: string
  options?: SiteOption[]
  /** True when synthesized locally because the server was unreachable */
  serverOffline?: boolean
}

// Known video-site hosts handled through yt-dlp on the server.
const SITE_HOSTS = [
  'youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'instagram.com',
  'tiktok.com', 'facebook.com', 'fb.watch', 'twitch.tv', 'x.com', 'twitter.com',
]

export function classifyLink(input: string): ClassifyResult {
  const raw = input.trim()
  if (!raw) return { kind: 'invalid' }
  const driveId = extractDriveFileId(raw)
  if (driveId) return { kind: 'drive', fileId: driveId }
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { kind: 'invalid' }
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    if (SITE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      return { kind: 'site', url: u.toString(), host }
    }
    return { kind: 'url', url: u.toString() }
  } catch {
    return { kind: 'invalid' }
  }
}

/**
 * Base origin of the download server (Node server with yt-dlp/ffmpeg).
 * Default '' = same origin (local dev / single-origin prod). On static
 * hosting (Cloudflare Pages/Workers) there is no same-origin download API —
 * the SPA fallback answers /api/* with index.html — so point this at a
 * reachable Shareware server via build env PUBLIC_DOWNLOAD_API_URL or the
 * runtime override localStorage `shareware:downloadApiUrl` (dev override).
 * Invalid saved values (e.g. a video-page URL saved by mistake) are ignored
 * so the build-time env still applies.
 */
const PROD_DOWNLOAD_BASE = 'https://shareware-downloads-448h.onrender.com'

export function configuredDownloadApiBase(): string {
  try {
    const ls = window.localStorage.getItem('shareware:downloadApiUrl')?.trim()
    if (ls) {
      const n = normalizeApiBase(ls)
      if (n) return n
    }
  } catch { /* storage unavailable */ }
  const env = import.meta.env.PUBLIC_DOWNLOAD_API_URL?.trim()
  if (env) {
    const n = normalizeApiBase(env)
    if (n) return n
  }
  // Public-deployment fallback: builds without PUBLIC_DOWNLOAD_API_URL
  // (e.g. Cloudflare GitHub builds) would otherwise use same-origin, but on
  // static hosting /api/* only returns the SPA page. Local/LAN dev keeps
  // same-origin, where the Node server serves the API itself.
  try {
    const h = window.location.hostname
    const isLocal = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.local') || !h.includes('.')
      || /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)
    if (!isLocal) return PROD_DOWNLOAD_BASE
  } catch { /* ignore */ }
  return ''
}

// Only a bare origin (optionally with a port) is a valid download-server
// base. A video-page URL (youtube.com/shorts/…), anything with a query or
// fragment, a non-root path, or unparsable text returns '' so callers fall
// back instead of sending API requests to the wrong host.
function normalizeApiBase(v: string): string {
  let b = v.replace(/\/+$/, '')
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(b)) {
    b = /^(localhost|127\.|0\.0\.0\.0|\[)/i.test(b) || b.includes(':') ? `http://${b}` : `https://${b}`
  }
  try {
    const u = new URL(b)
    if (SITE_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`))) return ''
    if (u.search || u.hash) return ''
    if (u.pathname && u.pathname !== '/') return ''
    return u.origin
  } catch { return '' }
}

const api = () => `${configuredDownloadApiBase()}/api/download`

export const driveDownloadEndpoint = (fileId: string, token?: string | null) =>
  `${api()}/${fileId}${token ? `?access_token=${encodeURIComponent(token)}` : ''}`

export const driveInfoEndpoint = (fileId: string, token?: string | null) =>
  `${api()}/${fileId}?info=1${token ? `&access_token=${encodeURIComponent(token)}` : ''}`

export const urlDownloadEndpoint = (url: string) =>
  `${api()}?url=${encodeURIComponent(url)}`

export const urlInfoEndpoint = (url: string) =>
  `${api()}?info=1&url=${encodeURIComponent(url)}`

export const siteInfoEndpoint = (url: string) =>
  `${api()}/site?info=1&url=${encodeURIComponent(url)}`

export const siteDownloadEndpoint = (url: string, formatId: string, title?: string) =>
  `${api()}/site?url=${encodeURIComponent(url)}&format=${encodeURIComponent(formatId)}${title ? `&title=${encodeURIComponent(title)}` : ''}`

/** Direct (no-server) href used only when our server is unreachable. */
export function directFallbackHref(target: DownloadTarget): string {
  return target.kind === 'drive' ? driveDirectUrl(target.fileId) : target.url
}

export function guessFilename(target: DownloadTarget): string {
  if (target.kind === 'drive') return `drive-${target.fileId}.mp4`
  try {
    const u = new URL(target.url)
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '')
    if (last.includes('.')) return last
    return /\.m3u8/i.test(u.pathname) ? `${last || 'stream'}.ts` : last || 'video.mp4'
  } catch { return 'video.mp4' }
}

export function triggerSave(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** Native browser download via server attachment disposition (streams to disk, no RAM buffering). */
export function triggerAnchorDownload(href: string): void {
  const a = document.createElement('a')
  a.href = href
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export const BLOB_LIMIT_BYTES = 1_500_000_000

export function formatDurationSec(sec?: number): string {
  return sec ? formatTime(sec) : ''
}
