import * as React from 'react'
import type { PlayerHandle } from '@/components/VideoPlayer'

/** Minimal YT IFrame API surface we use (no @types/youtube dependency). */
interface YTPlayer {
  playVideo: () => void
  pauseVideo: () => void
  seekTo: (sec: number, allowAhead: boolean) => void
  setPlaybackRate: (rate: number) => void
  getPlaybackRate: () => number
  getCurrentTime: () => number
  getPlayerState: () => number
  destroy: () => void
}
interface YTNamespace {
  Player: new (
    el: HTMLElement,
    opts: {
      videoId: string
      playerVars?: Record<string, string | number>
      events?: {
        onReady?: (e: { target: YTPlayer }) => void
        onStateChange?: (e: { data: number }) => void
        onError?: (e: { data: number }) => void
      }
    },
  ) => YTPlayer
}
interface YTWindow {
  YT?: YTNamespace
  onYouTubeIframeAPIReady?: () => void
}

const YT_ENDED = 0
const YT_PLAYING = 1
const YT_PAUSED = 2

let apiPromise: Promise<YTNamespace> | null = null
function loadYouTubeApi(): Promise<YTNamespace> {
  if (apiPromise) return apiPromise
  apiPromise = new Promise<YTNamespace>((resolve, reject) => {
    const w = window as unknown as YTWindow
    if (w.YT?.Player) { resolve(w.YT); return }
    const prev = w.onYouTubeIframeAPIReady
    w.onYouTubeIframeAPIReady = () => { prev?.(); if (w.YT) resolve(w.YT) }
    const tag = document.createElement('script')
    tag.src = 'https://www.youtube.com/iframe_api'
    tag.async = true
    tag.onerror = () => { apiPromise = null; reject(new Error('Could not load the YouTube player API — check your connection.')) }
    document.head.appendChild(tag)
  })
  return apiPromise
}

interface Props {
  videoId: string
  startAt?: number
  badge?: React.ReactNode
  onPlay?: () => void
  onPause?: () => void
  onSeeked?: (time: number) => void
  onRateChange?: (rate: number) => void
  onEnded?: () => void
  onError?: (message: string) => void
}

/**
 * YouTube playback via the official IFrame API, exposing the same
 * PlayerHandle as the file player so App's host-sync logic (play/pause/seek/
 * rate, drift correction, heartbeats) drives every guest's player identically.
 * Each client streams from YouTube directly; only control events sync.
 * Commands issued before the API/player is ready are queued and applied on ready.
 */
const YouTubePlayer = React.forwardRef<PlayerHandle, Props>(function YouTubePlayer(
  { videoId, startAt = 0, badge, onPlay, onPause, onSeeked, onRateChange, onEnded, onError },
  ref,
) {
  const wrapRef = React.useRef<HTMLDivElement>(null)
  const playerRef = React.useRef<YTPlayer | null>(null)
  const readyRef = React.useRef(false)
  const pendingRef = React.useRef<{ time?: number; playing?: boolean; rate?: number }>({})
  const ignoreNextSeekRef = React.useRef(false)
  const lastPosRef = React.useRef<{ t: number; at: number } | null>(null)
  const cb = React.useRef({ onPlay, onPause, onSeeked, onRateChange, onEnded, onError })
  cb.current = { onPlay, onPause, onSeeked, onRateChange, onEnded, onError }

  React.useImperativeHandle(ref, () => ({
    play: () => { pendingRef.current.playing = true; try { playerRef.current?.playVideo() } catch { /* not ready */ } },
    pause: () => { pendingRef.current.playing = false; try { playerRef.current?.pauseVideo() } catch { /* not ready */ } },
    seek: (t) => {
      pendingRef.current.time = Math.max(0, t)
      ignoreNextSeekRef.current = true
      try { playerRef.current?.seekTo(Math.max(0, t), true) } catch { /* not ready */ }
    },
    setRate: (r) => { pendingRef.current.rate = r; try { playerRef.current?.setPlaybackRate(r) } catch { /* not ready */ } },
    getTime: () => { try { return playerRef.current?.getCurrentTime() || 0 } catch { return 0 } },
    isPaused: () => { try { return !playerRef.current || playerRef.current.getPlayerState() !== YT_PLAYING } catch { return true } },
    getRate: () => { try { return playerRef.current?.getPlaybackRate() || 1 } catch { return 1 } },
  }), [])

  React.useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) return
    let cancelled = false
    let target: HTMLDivElement | null = document.createElement('div')
    wrap.prepend(target)
    readyRef.current = false
    playerRef.current = null
    pendingRef.current = {}
    lastPosRef.current = null
    let errorShown = false

    loadYouTubeApi()
      .then((YT) => {
        if (cancelled || !target) return
        const player = new YT.Player(target, {
          videoId,
          playerVars: {
            start: Math.max(0, Math.floor(startAt)),
            playsinline: 1,
            rel: 0,
            modestbranding: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (e) => {
              if (cancelled) return
              playerRef.current = e.target
              readyRef.current = true
              const pending = pendingRef.current
              pendingRef.current = {}
              try {
                if (pending.time != null) e.target.seekTo(pending.time, true)
                if (pending.rate != null) e.target.setPlaybackRate(pending.rate)
                if (pending.playing) e.target.playVideo()
                else if (pending.playing === false) e.target.pauseVideo()
              } catch { /* player busy */ }
            },
            onStateChange: (e) => {
              if (e.data === YT_PLAYING) cb.current.onPlay?.()
              else if (e.data === YT_PAUSED) cb.current.onPause?.()
              else if (e.data === YT_ENDED) cb.current.onEnded?.()
            },
            onError: (e) => {
              if (errorShown) return
              errorShown = true
              const msg = e.data === 100
                ? 'That YouTube video was not found (private, deleted, or wrong link).'
                : e.data === 101 || e.data === 150
                  ? 'This YouTube video cannot be embedded/played in other sites. Try a different video link.'
                  : 'YouTube refused to play this video here. Try a different link.'
              cb.current.onError?.(msg)
            },
          },
        })
        playerRef.current = player
      })
      .catch((err: Error) => { if (!cancelled) cb.current.onError?.(err.message) })

    return () => {
      cancelled = true
      readyRef.current = false
      try { playerRef.current?.destroy() } catch { /* already gone */ }
      playerRef.current = null
      target?.remove()
      target = null
    }
    // startAt is captured at creation (remount on change via key in App)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoId])

  // Detect user drags on YouTube's own progress bar (the API has no seek event)
  // and report them like the file player reports onSeeked.
  React.useEffect(() => {
    const iv = window.setInterval(() => {
      const p = playerRef.current
      if (!p || !readyRef.current) return
      try {
        const state = p.getPlayerState()
        const now = p.getCurrentTime()
        const last = lastPosRef.current
        if (state === YT_PLAYING && last) {
          if (ignoreNextSeekRef.current) {
            ignoreNextSeekRef.current = false
          } else {
            const expected = last.t + ((Date.now() - last.at) / 1000) * (p.getPlaybackRate() || 1)
            if (Math.abs(now - expected) > 2.5) cb.current.onSeeked?.(now)
          }
        }
        if (state === YT_PLAYING || state === YT_PAUSED) lastPosRef.current = { t: now, at: Date.now() }
      } catch { /* player torn down */ }
    }, 1000)
    return () => window.clearInterval(iv)
  }, [])

  return (
    <div ref={wrapRef} className="relative aspect-video w-full bg-black [&>iframe]:absolute [&>iframe]:inset-0 [&>iframe]:h-full [&>iframe]:w-full">
      {badge && <div className="pointer-events-none absolute top-3 left-3 z-10">{badge}</div>}
    </div>
  )
})

export default YouTubePlayer
