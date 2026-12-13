import * as React from 'react'
import {
  Play, Pause, Volume2, Volume1, VolumeX, Maximize, Minimize, PictureInPicture2,
  Settings, Check, Loader2, RotateCcw, ChevronLeft, ChevronRight, Gauge, Film,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { formatTime } from '@/lib/drive'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'

export interface PlayerHandle {
  play: () => void
  pause: () => void
  seek: (time: number) => void
  setRate: (rate: number) => void
  getTime: () => number
  isPaused: () => boolean
  getRate: () => number
}

interface Props {
  src: string
  poster?: string
  title?: string
  startAt?: number
  autoPlay?: boolean
  /** Rendered next to the time display (e.g. LIVE SYNC badge) */
  badge?: React.ReactNode
  onPlay?: () => void
  onPause?: () => void
  onSeeked?: (time: number) => void
  onRateChange?: (rate: number) => void
  onEnded?: () => void
  onError?: (message: string) => void
}

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

const Player = React.forwardRef<PlayerHandle, Props>(function Player(
  { src, poster, title, startAt = 0, autoPlay = false, badge, onPlay, onPause, onSeeked, onRateChange, onEnded, onError },
  ref,
) {
  const wrapRef = React.useRef<HTMLDivElement>(null)
  const videoRef = React.useRef<HTMLVideoElement>(null)
  const barRef = React.useRef<HTMLDivElement>(null)
  const hideTimer = React.useRef<number | undefined>(undefined)
  const clickTimer = React.useRef<number | undefined>(undefined)
  const flashTimer = React.useRef<number | undefined>(undefined)
  const scrubbing = React.useRef(false)
  const hlsRef = React.useRef<{ destroy: () => void; currentLevel: number; levels?: unknown[] } | null>(null)
  // Latest callbacks without re-binding listeners
  const cb = React.useRef({ onPlay, onPause, onSeeked, onRateChange, onEnded, onError })
  cb.current = { onPlay, onPause, onSeeked, onRateChange, onEnded, onError }

  const [playing, setPlaying] = React.useState(false)
  const [ended, setEnded] = React.useState(false)
  const [buffering, setBuffering] = React.useState(true)
  const [current, setCurrent] = React.useState(0)
  const [duration, setDuration] = React.useState(0)
  const [bufferedRanges, setBufferedRanges] = React.useState<{ start: number; end: number }[]>([])
  const [volume, setVolume] = React.useState(1)
  const [muted, setMuted] = React.useState(false)
  const [rate, setRate] = React.useState(1)
  const [controlsVisible, setControlsVisible] = React.useState(true)
  const [isFs, setIsFs] = React.useState(false)
  const [menuOpen, setMenuOpen] = React.useState(false)
  const [hoverRatio, setHoverRatio] = React.useState<number | null>(null)
  const [scrubRatio, setScrubRatio] = React.useState<number | null>(null)
  const [flash, setFlash] = React.useState<{ kind: string; key: number } | null>(null)
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null)
  const [levels, setLevels] = React.useState<{ height?: number; bitrate?: number }[]>([])
  const [level, setLevel] = React.useState(-1) // -1 = auto
  const [retryKey, setRetryKey] = React.useState(0)
  const [isPip, setIsPip] = React.useState(false)
  // Poster handling: remote poster, or a frame captured from the video itself
  // (same-origin/proxy/local sources only), shown until the first real frame.
  const [generatedPoster, setGeneratedPoster] = React.useState<string | null>(null)
  const [posterFailed, setPosterFailed] = React.useState(false)
  const [hasFrame, setHasFrame] = React.useState(false)
  const captureDone = React.useRef(false)

  const video = () => videoRef.current

  React.useImperativeHandle(ref, () => ({
    play: () => void video()?.play().catch(() => {}),
    pause: () => video()?.pause(),
    seek: (t) => { const v = video(); if (v) v.currentTime = Math.max(0, t) },
    setRate: (r) => { const v = video(); if (v) v.playbackRate = r },
    getTime: () => video()?.currentTime ?? 0,
    isPaused: () => video()?.paused ?? true,
    getRate: () => video()?.playbackRate ?? 1,
  }), [])

  const showFlash = (kind: string) => {
    setFlash({ kind, key: Date.now() })
    window.clearTimeout(flashTimer.current)
    // Unmount after the ping animation — the element must not linger on screen.
    flashTimer.current = window.setTimeout(() => setFlash(null), 560)
  }

  React.useEffect(() => () => {
    window.clearTimeout(flashTimer.current)
    window.clearTimeout(clickTimer.current)
    window.clearTimeout(hideTimer.current)
  }, [])

  const pokeControls = React.useCallback(() => {
    setControlsVisible(true)
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => {
      const v = videoRef.current
      if (v && !v.paused && !menuOpen) setControlsVisible(false)
    }, 2600)
  }, [menuOpen])

  React.useEffect(() => { pokeControls() }, [playing, pokeControls])

  // Capture a poster frame from the video itself when no remote thumbnail was
  // given. Only possible for same-origin (proxy), blob (local file) sources —
  // cross-origin/MSE frames taint the canvas and are caught below.
  const tryCapturePoster = React.useCallback(() => {
    const v = videoRef.current
    if (!v || captureDone.current || poster || !v.videoWidth || v.readyState < 2) return
    try {
      const url = new URL(v.currentSrc || src, window.location.href)
      if (url.origin !== window.location.origin && url.protocol !== 'blob:') return
      const scale = Math.min(1, 640 / v.videoWidth)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(v.videoWidth * scale))
      canvas.height = Math.max(1, Math.round(v.videoHeight * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
      setGeneratedPoster(canvas.toDataURL('image/jpeg', 0.72))
      captureDone.current = true
    } catch { /* tainted canvas — placeholder tile remains */ }
  }, [poster, src])

  // ---- Source / HLS setup -------------------------------------------------
  React.useEffect(() => {
    const v = videoRef.current
    if (!v || !src) return
    setErrorMsg(null); setBuffering(true); setEnded(false); setCurrent(0); setDuration(0); setLevels([]); setLevel(-1)
    setGeneratedPoster(null); setPosterFailed(false); setHasFrame(false); captureDone.current = false
    let destroyed = false
    interface HlsLike {
      destroy: () => void; currentLevel: number
      levels: { height?: number; bitrate?: number }[]
      on: (e: string, h: (e: string, d: unknown) => void) => void
      loadSource: (s: string) => void; attachMedia: (el: HTMLVideoElement) => void
      recoverMediaError: () => void; startLoad: () => void
    }
    let hls: HlsLike | null = null

    const applyStart = () => { if (startAt > 0) { try { v.currentTime = startAt } catch { /* meta not ready */ } } }

    if (/\.m3u8(\?|$)/i.test(src) && !v.canPlayType('application/vnd.apple.mpegurl')) {
      void import('hls.js').then(({ default: Hls }) => {
        if (destroyed || !Hls.isSupported()) { if (!destroyed) setErrorMsg('HLS is not supported in this browser.'); return }
        hls = new Hls({ enableWorker: true, backBufferLength: 90 }) as unknown as HlsLike
        const hlsInst = hls
        hlsRef.current = hls as { destroy: () => void; currentLevel: number }
        hlsInst.on('hlsManifestParsed' as never, ((_e: string, data: unknown) => {
          const lv = (data as { levels?: { height?: number; bitrate?: number }[] })?.levels ?? []
          setLevels(lv)
        }) as never)
        hlsInst.on('hlsError' as never, ((_e: string, data: unknown) => {
          const d = data as { fatal?: boolean; type?: string; response?: { code?: number } }
          if (!d.fatal) return
          if (d.type === 'mediaError') hlsInst.recoverMediaError()
          else if (d.type === 'networkError') hlsInst.startLoad()
          else { setErrorMsg(`Stream error (${d.response?.code ?? 'unknown'}). Try the Google player instead.`); cb.current.onError?.('HLS stream failed') }
        }) as never)
        hlsInst.loadSource(src)
        hlsInst.attachMedia(v)
        applyStart()
        if (autoPlay) void v.play().catch(() => {})
      })
    } else {
      v.src = src
      applyStart()
      if (autoPlay) void v.play().catch(() => {})
    }
    return () => { destroyed = true; hls?.destroy(); hlsRef.current = null }
    // startAt/autoPlay intentionally only applied on src change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, retryKey])

  // ---- Fullscreen / PiP tracking ------------------------------------------
  React.useEffect(() => {
    const onFs = () => setIsFs(document.fullscreenElement === wrapRef.current)
    const onPip = () => setIsPip(document.pictureInPictureElement === videoRef.current)
    document.addEventListener('fullscreenchange', onFs)
    document.addEventListener('enterpictureinpicture', onPip)
    document.addEventListener('leavepictureinpicture', onPip)
    return () => {
      document.removeEventListener('fullscreenchange', onFs)
      document.removeEventListener('enterpictureinpicture', onPip)
      document.removeEventListener('leavepictureinpicture', onPip)
    }
  }, [])

  const togglePlay = React.useCallback(() => {
    const v = videoRef.current; if (!v) return
    if (v.paused) { void v.play().catch(() => {}); showFlash('play') } else { v.pause(); showFlash('pause') }
  }, [])

  const seekBy = React.useCallback((d: number) => {
    const v = videoRef.current; if (!v || !Number.isFinite(v.duration)) return
    v.currentTime = Math.min(v.duration, Math.max(0, v.currentTime + d))
    showFlash(d > 0 ? 'fwd' : 'back')
  }, [])

  const setSpeed = (r: number) => {
    const v = videoRef.current; if (!v) return
    v.playbackRate = r; setRate(r); cb.current.onRateChange?.(r)
  }

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void wrapRef.current?.requestFullscreen().catch(() => {})
  }

  const togglePip = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await videoRef.current?.requestPictureInPicture()
    } catch { /* not allowed */ }
  }

  // ---- Keyboard shortcuts (YouTube-style) ----------------------------------
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      const v = videoRef.current; if (!v) return
      const k = e.key.toLowerCase()
      if (k === ' ' || k === 'k') { e.preventDefault(); togglePlay() }
      else if (k === 'j' || k === 'l' || k === 'arrowleft' || k === 'arrowright') {
        e.preventDefault()
        const step = (k === 'j') ? -10 : (k === 'l') ? 10 : (k === 'arrowleft' ? -5 : 5) * (e.shiftKey ? 2 : 1)
        seekBy(step)
      } else if (k === 'arrowup' || k === 'arrowdown') {
        e.preventDefault()
        const nv = Math.min(1, Math.max(0, v.volume + (k === 'arrowup' ? 0.1 : -0.1)))
        v.volume = nv; v.muted = nv === 0; setVolume(nv); setMuted(nv === 0)
      } else if (k === 'm') { v.muted = !v.muted; setMuted(v.muted) }
      else if (k === 'f') toggleFullscreen()
      else if (k === 'i') void togglePip()
      else if (/^[0-9]$/.test(k) && Number.isFinite(v.duration)) { v.currentTime = (v.duration * Number(k)) / 10 }
      pokeControls()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, seekBy, pokeControls])

  // ---- Seek bar ------------------------------------------------------------
  const ratioFromEvent = (e: React.PointerEvent | React.MouseEvent) => {
    const el = barRef.current; if (!el) return 0
    const r = el.getBoundingClientRect()
    return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
  }
  const onBarPointerDown = (e: React.PointerEvent) => {
    e.stopPropagation()
    scrubbing.current = true
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    setScrubRatio(ratioFromEvent(e))
  }
  const onBarPointerMove = (e: React.PointerEvent) => {
    const r = ratioFromEvent(e)
    setHoverRatio(r)
    if (scrubbing.current) setScrubRatio(r)
  }
  const onBarPointerUp = (e: React.PointerEvent) => {
    if (!scrubbing.current) return
    scrubbing.current = false
    const r = ratioFromEvent(e)
    const v = videoRef.current
    if (v && Number.isFinite(v.duration)) v.currentTime = r * v.duration
    setScrubRatio(null)
  }

  const playedRatio = duration > 0 ? (scrubRatio ?? current / duration) : 0
  const hoverTime = hoverRatio != null && duration > 0 ? hoverRatio * duration : null

  const updateBuffered = () => {
    const v = videoRef.current; if (!v || !Number.isFinite(v.duration) || v.duration === 0) return
    const ranges: { start: number; end: number }[] = []
    for (let i = 0; i < v.buffered.length; i++) ranges.push({ start: v.buffered.start(i) / v.duration, end: v.buffered.end(i) / v.duration })
    setBufferedRanges(ranges)
  }

  const onCenterClick = (e: React.MouseEvent) => {
    const el = wrapRef.current; if (!el) return
    const r = el.getBoundingClientRect()
    const x = (e.clientX - r.left) / r.width
    window.clearTimeout(clickTimer.current)
    if (x < 0.35) { seekBy(-10) }
    else if (x > 0.65) { seekBy(10) }
    else {
      clickTimer.current = window.setTimeout(togglePlay, 220)
    }
  }

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2

  return (
    <div
      ref={wrapRef}
      className="group/player relative aspect-video w-full overflow-hidden bg-black select-none"
      onMouseMove={pokeControls}
      onMouseLeave={() => { if (!videoRef.current?.paused) setControlsVisible(false) }}
      style={{ cursor: controlsVisible ? 'default' : 'none' }}
    >
      <video
        ref={videoRef}
        className="h-full w-full"
        poster={poster}
        playsInline
        preload="auto"
        onClick={onCenterClick}
        onDoubleClick={(e) => { e.preventDefault(); window.clearTimeout(clickTimer.current); toggleFullscreen() }}
        onPlay={() => { setPlaying(true); setEnded(false); cb.current.onPlay?.(); pokeControls() }}
        onPause={() => { setPlaying(false); cb.current.onPause?.(); setControlsVisible(true) }}
        onEnded={() => { setEnded(true); cb.current.onEnded?.() }}
        onWaiting={() => setBuffering(true)}
        onSeeking={() => setBuffering(true)}
        onCanPlay={() => { setBuffering(false); tryCapturePoster() }}
        onPlaying={() => { setBuffering(false); setHasFrame(true) }}
        onLoadedMetadata={(e) => { setDuration(e.currentTarget.duration || 0); if (startAt > 0 && e.currentTarget.currentTime === 0) { try { e.currentTarget.currentTime = startAt } catch { /* ignore */ } } updateBuffered(); tryCapturePoster() }}
        onDurationChange={(e) => setDuration(e.currentTarget.duration || 0)}
        onTimeUpdate={(e) => { setCurrent(e.currentTarget.currentTime); if (e.currentTarget.currentTime > 0.05) setHasFrame(true); updateBuffered() }}
        onProgress={updateBuffered}
        onVolumeChange={(e) => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted) }}
        onRateChange={(e) => setRate(e.currentTarget.playbackRate)}
        onSeeked={(e) => { setBuffering(false); cb.current.onSeeked?.(e.currentTarget.currentTime) }}
        onError={() => {
          const v = videoRef.current
          if (!v || v.src === '' || levels.length) return
          const msg = 'This file could not be streamed directly (Drive may block range requests, or the file is not shared "Anyone with the link"). Try the Google player, or run the server proxy.'
          setErrorMsg(msg); cb.current.onError?.(msg)
        }}
      />

      {/* Poster / thumbnail until the first real frame plays */}
      {!hasFrame && !errorMsg && (
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute inset-0 bg-gradient-to-br from-neutral-800 via-neutral-900 to-black" />
          {(generatedPoster || (poster && !posterFailed)) ? (
            <img
              src={generatedPoster ?? poster}
              alt=""
              className="absolute inset-0 h-full w-full object-cover"
              onError={() => setPosterFailed(true)}
            />
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-neutral-500">
              <Film className="size-16 opacity-40" />
              {title && <span className="max-w-[70%] truncate px-2 text-sm font-medium text-neutral-400">{title}</span>}
            </div>
          )}
        </div>
      )}

      {/* Buffering spinner */}
      {buffering && !errorMsg && !ended && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <Loader2 className="size-14 animate-spin text-white/80" />
        </div>
      )}

      {/* Center flash feedback */}
      {flash && (
        <div key={flash.key} className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="flex size-20 animate-ping items-center justify-center rounded-full bg-black/60 text-white [animation-iteration-count:1] [animation-duration:450ms] [animation-fill-mode:forwards]">
            {flash.kind === 'play' && <Play className="size-10 fill-white" />}
            {flash.kind === 'pause' && <Pause className="size-10 fill-white" />}
            {flash.kind === 'back' && <span className="flex items-center text-sm font-semibold"><ChevronLeft className="size-6" />10</span>}
            {flash.kind === 'fwd' && <span className="flex items-center text-sm font-semibold">10<ChevronRight className="size-6" /></span>}
          </div>
        </div>
      )}

      {/* Big play / replay when paused or ended */}
      {(!playing || ended) && !buffering && !errorMsg && (
        <button
          type="button"
          aria-label={ended ? 'Replay' : 'Play'}
          onClick={(e) => { e.stopPropagation(); if (ended && videoRef.current) { videoRef.current.currentTime = 0 } togglePlay() }}
          className="absolute inset-0 flex items-center justify-center bg-black/25 transition hover:bg-black/35"
        >
          <span className="flex size-20 items-center justify-center rounded-full bg-red-600 text-white shadow-2xl transition hover:scale-105 hover:bg-red-500">
            {ended ? <RotateCcw className="size-9" /> : <Play className="ml-1 size-10 fill-white" />}
          </span>
        </button>
      )}

      {/* Error overlay */}
      {errorMsg && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/80 px-6 text-center">
          <p className="max-w-md text-sm text-white/85">{errorMsg}</p>
          <Button size="sm" variant="secondary" onClick={() => setRetryKey((k) => k + 1)}><RotateCcw /> Retry stream</Button>
        </div>
      )}

      {/* Controls */}
      <div
        className={cn(
          'absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-3 pt-10 pb-2 transition-opacity duration-200 sm:px-4',
          controlsVisible || menuOpen ? 'opacity-100' : 'pointer-events-none opacity-0',
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Settings menu */}
        {menuOpen && (
          <div className="absolute right-3 bottom-20 w-60 overflow-hidden rounded-xl bg-neutral-900/95 text-sm text-white shadow-2xl backdrop-blur sm:right-4">
            <div className="flex items-center gap-2 border-b border-white/10 px-4 py-3 font-medium"><Gauge className="size-4" /> Playback speed</div>
            <div className="max-h-44 overflow-y-auto py-1">
              {SPEEDS.map((s) => (
                <button key={s} type="button" onClick={() => setSpeed(s)} className="flex w-full items-center gap-2 px-4 py-1.5 text-left hover:bg-white/10">
                  <span className="w-4">{rate === s && <Check className="size-4" />}</span>
                  {s === 1 ? 'Normal' : `${s}×`}
                </button>
              ))}
            </div>
            {levels.length > 0 && (
              <>
                <div className="border-t border-white/10 px-4 py-3 font-medium">Quality</div>
                <div className="max-h-40 overflow-y-auto py-1 pb-2">
                  <button type="button" onClick={() => { setLevel(-1); if (hlsRef.current) hlsRef.current.currentLevel = -1 }} className="flex w-full items-center gap-2 px-4 py-1.5 hover:bg-white/10">
                    <span className="w-4">{level === -1 && <Check className="size-4" />}</span>Auto
                  </button>
                  {levels.map((lv, i) => (
                    <button key={i} type="button" onClick={() => { setLevel(i); if (hlsRef.current) hlsRef.current.currentLevel = i }} className="flex w-full items-center gap-2 px-4 py-1.5 hover:bg-white/10">
                      <span className="w-4">{level === i && <Check className="size-4" />}</span>
                      {lv.height ? `${lv.height}p` : `${Math.round((lv.bitrate ?? 0) / 1000)} kbps`}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        )}

        {/* Seek bar */}
        <div
          ref={barRef}
          role="slider"
          aria-label="Seek"
          aria-valuemin={0} aria-valuemax={Math.round(duration)} aria-valuenow={Math.round(current)}
          className="group/bar relative flex h-4 cursor-pointer items-center"
          onPointerDown={onBarPointerDown}
          onPointerMove={onBarPointerMove}
          onPointerUp={onBarPointerUp}
          onPointerLeave={() => { setHoverRatio(null); if (!scrubbing.current) setScrubRatio(null) }}
        >
          <div className="relative h-1 w-full rounded-full bg-white/25 transition-all group-hover/bar:h-1.5">
            {bufferedRanges.map((r, i) => (
              <div key={i} className="absolute top-0 h-full rounded-full bg-white/35" style={{ left: `${r.start * 100}%`, width: `${(r.end - r.start) * 100}%` }} />
            ))}
            <div className="absolute top-0 left-0 h-full rounded-full bg-red-600" style={{ width: `${playedRatio * 100}%` }}>
              <span className="absolute top-1/2 -right-1.5 size-3.5 -translate-y-1/2 rounded-full bg-red-600 shadow transition-transform" />
            </div>
          </div>
          {hoverTime != null && hoverRatio != null && (
            <span className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded bg-black/85 px-1.5 py-0.5 text-xs font-medium text-white" style={{ left: `${hoverRatio * 100}%` }}>
              {formatTime(hoverTime)}
            </span>
          )}
        </div>

        {/* Button row */}
        <div className="flex items-center gap-1 text-white sm:gap-2">
          <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={togglePlay} aria-label={playing ? 'Pause (k)' : 'Play (k)'}>
            {playing ? <Pause className="fill-white" /> : <Play className="fill-white" />}
          </Button>
          <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={() => seekBy(-10)} aria-label="Back 10 seconds (j)">
            <span className="relative"><RotateCcw className="size-5 -scale-x-100" /><span className="absolute inset-0 flex items-center justify-center text-[7px] font-bold">10</span></span>
          </Button>
          <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={() => seekBy(10)} aria-label="Forward 10 seconds (l)">
            <span className="relative"><RotateCcw className="size-5" /><span className="absolute inset-0 flex items-center justify-center text-[7px] font-bold">10</span></span>
          </Button>

          <div className="group/vol flex items-center">
            <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={() => { const v = videoRef.current; if (v) { v.muted = !v.muted; setMuted(v.muted) } }} aria-label="Mute (m)">
              <VolumeIcon />
            </Button>
            <div className="w-0 overflow-hidden opacity-0 transition-all duration-200 group-hover/vol:w-24 group-hover/vol:opacity-100">
              <Slider
                value={[muted ? 0 : volume]}
                max={1} step={0.01}
                onValueChange={([nv]) => { const v = videoRef.current; if (v) { v.volume = nv; v.muted = nv === 0; setVolume(nv); setMuted(nv === 0) } }}
                className="[&_[data-slot=slider-range]]:bg-white [&_[data-slot=slider-track]]:bg-white/30"
              />
            </div>
          </div>

          <span className="ml-1 text-xs font-medium whitespace-nowrap text-white/90 sm:text-sm">
            {formatTime(scrubRatio != null ? scrubRatio * duration : current)}
            <span className="text-white/50"> / {formatTime(duration)}</span>
          </span>
          {badge}
          {title && <span className="ml-2 hidden min-w-0 truncate text-sm text-white/70 lg:block">{title}</span>}

          <div className="ml-auto flex items-center gap-1 sm:gap-2">
            <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={() => setMenuOpen((o) => !o)} aria-label="Settings">
              <Settings className={cn('transition-transform', menuOpen && 'rotate-45')} />
            </Button>
            <Button type="button" variant="ghost" size="icon" className={cn('hidden text-white hover:bg-white/10 hover:text-white sm:inline-flex', isPip && 'bg-white/15')} onClick={() => void togglePip()} aria-label="Picture in picture (i)">
              <PictureInPicture2 />
            </Button>
            <Button type="button" variant="ghost" size="icon" className="text-white hover:bg-white/10 hover:text-white" onClick={toggleFullscreen} aria-label="Fullscreen (f)">
              {isFs ? <Minimize /> : <Maximize />}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
})

export default Player
