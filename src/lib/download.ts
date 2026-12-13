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

export const driveDownloadEndpoint = (fileId: string, token?: string | null) =>
  `/api/download/${fileId}${token ? `?access_token=${encodeURIComponent(token)}` : ''}`

export const driveInfoEndpoint = (fileId: string, token?: string | null) =>
  `/api/download/${fileId}?info=1${token ? `&access_token=${encodeURIComponent(token)}` : ''}`

export const urlDownloadEndpoint = (url: string) =>
  `/api/download?url=${encodeURIComponent(url)}`

export const urlInfoEndpoint = (url: string) =>
  `/api/download?info=1&url=${encodeURIComponent(url)}`

export const siteInfoEndpoint = (url: string) =>
  `/api/download/site?info=1&url=${encodeURIComponent(url)}`

export const siteDownloadEndpoint = (url: string, formatId: string, title?: string) =>
  `/api/download/site?url=${encodeURIComponent(url)}&format=${encodeURIComponent(formatId)}${title ? `&title=${encodeURIComponent(title)}` : ''}`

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
