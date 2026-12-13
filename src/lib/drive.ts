export interface DriveFile {
  id: string
  name?: string
}

/** Extract a Google Drive file id from a share link, uc/open URL, or a bare id. */
export function extractDriveFileId(input: string): string | null {
  const s = input.trim()
  if (!s) return null
  const patterns = [
    /drive\.google\.com\/file\/d\/([-\w]{10,})/,
    /drive\.google\.com\/(?:open|uc)\?[^#]*\bid=([-\w]{10,})/,
    /docs\.google\.com\/(?:file\/d|document\/d|spreadsheets\/d|presentation\/d)\/([-\w]{10,})/,
    /[?&]id=([-\w]{25,})/,
  ]
  for (const re of patterns) {
    const m = s.match(re)
    if (m) return m[1]
  }
  // Bare id: Drive ids are ~28-44 chars of [A-Za-z0-9_-]
  if (/^[-\w]{20,64}$/.test(s)) return s
  return null
}

export function isDriveUrl(input: string): boolean {
  return /drive\.google\.com|docs\.google\.com/.test(input)
}

/** Google's own smooth preview player (iframe). Best playback without our server. */
export const drivePreviewUrl = (id: string) =>
  `https://drive.google.com/file/d/${id}/preview`

/** Direct download URL — browser <video> can range-stream small/public files from this. */
export const driveDirectUrl = (id: string) =>
  `https://drive.google.com/uc?export=download&id=${id}`

/** Our server proxy: forwards Range requests -> smooth YouTube-style seeking. */
export const driveProxyUrl = (id: string) => `/api/stream/${id}`

export const driveThumbnailUrl = (id: string, width = 1280) =>
  `https://drive.google.com/thumbnail?id=${id}&sz=w${width}`

export function guessMimeFromName(name: string): string | null {
  const ext = name.split('.').pop()?.toLowerCase()
  const map: Record<string, string> = {
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    mkv: 'video/x-matroska', m4v: 'video/x-m4v', ogv: 'video/ogg', m3u8: 'application/vnd.apple.mpegurl',
  }
  return ext ? map[ext] ?? null : null
}

/** Parse ?t=90, ?t=1m30s, ?t=1h2m3s into seconds. */
export function parseTimestamp(value: string | null): number {
  if (!value) return 0
  const plain = Number(value)
  if (Number.isFinite(plain)) return plain
  let seconds = 0
  const re = /(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?/
  const m = value.match(re)
  if (m) {
    if (m[1]) seconds += Number(m[1]) * 3600
    if (m[2]) seconds += Number(m[2]) * 60
    if (m[3]) seconds += Number(m[3])
  }
  return seconds
}

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const s = Math.floor(sec % 60)
  const m = Math.floor((sec / 60) % 60)
  const h = Math.floor(sec / 3600)
  const ss = String(s).padStart(2, '0')
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`
  return `${m}:${ss}`
}

const ROOM_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function generateRoomCode(length = 6): string {
  const buf = new Uint8Array(length)
  crypto.getRandomValues(buf)
  return Array.from(buf, (b) => ROOM_ALPHABET[b % ROOM_ALPHABET.length]).join('')
}

export const AVATAR_COLORS = [
  'bg-red-500', 'bg-orange-500', 'bg-amber-500', 'bg-green-600', 'bg-teal-600',
  'bg-sky-600', 'bg-violet-600', 'bg-pink-600', 'bg-rose-500', 'bg-indigo-600',
]
export function colorForName(name: string): string {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}
export function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?'
}
