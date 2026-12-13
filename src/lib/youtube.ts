import { parseTimestamp } from '@/lib/drive'

export interface YouTubeRef {
  videoId: string
  start: number
}

/** Parse a YouTube watch/share/shorts/live/embed URL into its video id + start offset. */
export function parseYouTube(input: string): YouTubeRef | null {
  try {
    const u = new URL(input.trim())
    const host = u.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '')
    let id: string | null = null
    if (host === 'youtu.be') {
      id = u.pathname.split('/').filter(Boolean)[0] || null
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com' || host.endsWith('.youtube.com')) {
      id = u.searchParams.get('v')
        || u.pathname.match(/^\/(?:shorts|live|embed|v)\/([-\w]+)/)?.[1]
        || null
    }
    if (!id || !/^[-\w]{6,20}$/.test(id)) return null
    const start = parseTimestamp(u.searchParams.get('t') ?? u.searchParams.get('start'))
    return { videoId: id, start }
  } catch {
    return null
  }
}

export const youtubeWatchUrl = (videoId: string) => `https://www.youtube.com/watch?v=${videoId}`

export const youtubeThumbnailUrl = (videoId: string, large = false) =>
  `https://i.ytimg.com/vi/${videoId}/${large ? 'maxresdefault' : 'hqdefault'}.jpg`
