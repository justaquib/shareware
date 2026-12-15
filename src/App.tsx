import * as React from 'react'
import {
  Play, QrCode, Users, Upload, MonitorPlay, Moon, Sun, ArrowLeft,
  Share2, MessageSquare, Radio, Wifi, WifiOff, AlertTriangle, Clapperboard,
  ShieldCheck, Zap, FolderOpen, HardDrive, Link2, LogOut, CloudCheck, Download, Globe,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { TooltipProvider } from '@/components/ui/tooltip'
import Player, { type PlayerHandle } from '@/components/VideoPlayer'
import YouTubePlayer from '@/components/YouTubePlayer'
import { parseYouTube, youtubeWatchUrl, youtubeThumbnailUrl } from '@/lib/youtube'
import VideoThumbnail from '@/components/VideoThumbnail'
import { SharePanel, MemberAvatars } from '@/components/SharePanel'
import { ChatPanel } from '@/components/ChatPanel'
import { GoogleConnectDialog, GoogleDriveBrowser } from '@/components/GoogleDriveBrowser'
import DownloadVideo from '@/components/DownloadVideo'
import { useWatchParty } from '@/hooks/useWatchParty'
import { useGoogleDrive } from '@/hooks/useGoogleDrive'
import {
  fetchRecentVideos, bigThumbnail, formatDurationMillis, formatBytes,
  type DriveFileItem,
} from '@/lib/googleDrive'
import {
  extractDriveFileId, isDriveUrl, drivePreviewUrl, driveDirectUrl,
  driveProxyUrl, driveThumbnailUrl, generateRoomCode, parseTimestamp, formatTime,
} from '@/lib/drive'
import { cn } from '@/lib/utils'
import { configuredSyncBase, syncWsUrl } from '@/lib/syncServer'
import type { SyncControlEvent } from '@/lib/types'

const SAMPLE_HLS = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'
const SAMPLE_MP4 = 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4'
const SAMPLE_YOUTUBE = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'

/** A direct media URL hosted anywhere (public .mp4/.webm/.m3u8 etc.), not a Drive share link. */
function directMediaUrl(input: string): string | null {
  try {
    const u = new URL(input.trim())
    return /\.(mp4|webm|mov|m4v|ogv|m3u8)$/i.test(u.pathname) ? u.toString() : null
  } catch { return null }
}

type SourceMode = 'proxy' | 'embed' | 'direct' | 'file' | 'custom' | 'youtube'

function readUrlParams() {
  const p = new URLSearchParams(window.location.search)
  return {
    room: p.get('room')?.toUpperCase() || null,
    file: p.get('file') || (p.get('drive') ? extractDriveFileId(p.get('drive')!) : null),
    src: p.get('src'),
    t: parseTimestamp(p.get('t')),
  }
}

export default function App() {
  // Theme (dark-first cinema look, persisted)
  React.useEffect(() => {
    const saved = localStorage.getItem('shareware:theme')
    document.documentElement.classList.toggle('dark', saved !== 'light')
  }, [])
  const [dark, setDark] = React.useState(() => localStorage.getItem('shareware:theme') !== 'light')
  const toggleTheme = () => {
    const next = !dark
    setDark(next)
    localStorage.setItem('shareware:theme', next ? 'dark' : 'light')
    document.documentElement.classList.toggle('dark', next)
  }

  // -- URL / room state --
  const [initial] = React.useState(readUrlParams)
  const [view, setView] = React.useState<'home' | 'watch'>(initial.room || initial.file || initial.src ? 'watch' : 'home')
  const [section, setSection] = React.useState<'watch' | 'download'>('watch')
  const [room, setRoom] = React.useState<string | null>(initial.room)
  const [fileId, setFileId] = React.useState<string | null>(initial.file)
  const [customSrc, setCustomSrc] = React.useState<string | null>(initial.src)
  const [startAt] = React.useState(initial.t)
  const [playerStartAt, setPlayerStartAt] = React.useState(initial.t)

  // -- Home form --
  const [name, setName] = React.useState(() => {
    const saved = localStorage.getItem('shareware:name') || ''
    // Guard against stale/garbage values (e.g. a URL pasted into the name field)
    return /^https?:\/\//i.test(saved) || saved.length > 32 ? '' : saved
  })
  const [driveInput, setDriveInput] = React.useState('')
  const [joinInput, setJoinInput] = React.useState('')
  const [homeError, setHomeError] = React.useState<string | null>(null)

  // -- Local file --
  const [localFile, setLocalFile] = React.useState<File | null>(null)
  const [localUrl, setLocalUrl] = React.useState<string | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)

  // -- Google Drive connection --
  const gdrive = useGoogleDrive()
  const [connectOpen, setConnectOpen] = React.useState(false)
  const [browserOpen, setBrowserOpen] = React.useState(false)
  const [recentVideos, setRecentVideos] = React.useState<DriveFileItem[]>([])
  const [selectedTitle, setSelectedTitle] = React.useState<string | null>(null)
  const [selectedPoster, setSelectedPoster] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!gdrive.connected || !gdrive.token) { setRecentVideos([]); return }
    let cancelled = false
    fetchRecentVideos(gdrive.token.value, 8)
      .then((f) => { if (!cancelled) setRecentVideos(f) })
      .catch(() => { if (!cancelled) setRecentVideos([]) })
    return () => { cancelled = true }
  }, [gdrive.connected, gdrive.token])

  // -- Source mode / server probe --
  const [proxyAvailable, setProxyAvailable] = React.useState<boolean | null>(null)
  const [modeOverride, setModeOverride] = React.useState<SourceMode | null>(null)

  React.useEffect(() => {
    let cancelled = false
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), 2500)
    fetch('/api/health', { signal: ctrl.signal })
      // Require the JSON {ok:true} body: static hosts with SPA fallback
      // answer /api/health with index.html (200), which is NOT the Node
      // stream-proxy server — Drive must fall back to Google embed there.
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const body = await r.json().catch(() => null) as { ok?: boolean } | null
        if (!cancelled) setProxyAvailable(body?.ok === true)
      })
      .catch(() => { if (!cancelled) setProxyAvailable(false) })
      .finally(() => window.clearTimeout(timer))
    return () => { cancelled = true; ctrl.abort() }
  }, [])

  const ytRef = customSrc ? parseYouTube(customSrc) : null
  const derivedMode: SourceMode = localFile ? 'file'
    : customSrc ? (ytRef ? 'youtube' : 'custom')
    : proxyAvailable ? 'proxy'
    : 'embed'
  const mode: SourceMode = modeOverride ?? derivedMode
  const isEmbed = mode === 'embed'

  const playerRef = React.useRef<PlayerHandle>(null)
  const suppressBroadcast = React.useRef(false)
  const restoreRateTimer = React.useRef<number | undefined>(undefined)
  const [toast, setToast] = React.useState<string | null>(null)
  const [shareTime, setShareTime] = React.useState(startAt)
  const [theater, setTheater] = React.useState(false)
  const [streamError, setStreamError] = React.useState<string | null>(null)
  const [syncUrlInput, setSyncUrlInput] = React.useState(() => configuredSyncBase() ?? '')

  const showToast = React.useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 3400)
  }, [])

  // -- Watch party --
  const party = useWatchParty(room, name || 'Guest', view === 'watch' && Boolean(room))
  const { sendControl, canControl, latencyMs } = party

  const broadcast = React.useCallback((type: 'play' | 'pause' | 'seek' | 'rate' | 'sync') => {
    if (suppressBroadcast.current || !canControl || isEmbed) return
    const p = playerRef.current
    if (!p) return
    sendControl({ type, time: p.getTime(), playing: !p.isPaused(), rate: p.getRate() })
  }, [sendControl, canControl, isEmbed])

  // Apply a remote sync event with drift correction (seek if far, rate-nudge if close)
  const applyRemote = React.useCallback((ev: SyncControlEvent) => {
    const p = playerRef.current
    if (isEmbed || !p) {
      showToast(ev.playing ? `${ev.fromName ?? 'Host'} pressed play` : `${ev.fromName ?? 'Host'} paused`)
      return
    }
    suppressBroadcast.current = true
    window.clearTimeout(restoreRateTimer.current)
    const expected = ev.playing ? ev.time + Math.max(0, (Date.now() - ev.at) / 1000) * ev.rate : ev.time
    const drift = p.getTime() - expected // + = we're ahead, - = we're behind

    if (!ev.playing) {
      if (Math.abs(drift) > 0.3) p.seek(expected)
      p.pause()
    } else {
      if (Math.abs(drift) > 1.2) {
        p.seek(expected)
        p.setRate(ev.rate)
      } else if (Math.abs(drift) > 0.18) {
        // Gentle catch-up: speed up when behind, slow down when ahead, then restore.
        const adj = drift < 0
          ? Math.min(ev.rate * 1.25, ev.rate + Math.abs(drift) * 0.15)
          : Math.max(ev.rate * 0.6, ev.rate - Math.abs(drift) * 0.15)
        p.setRate(adj)
        restoreRateTimer.current = window.setTimeout(() => { playerRef.current?.setRate(ev.rate); suppressBroadcast.current = false }, 1600)
      } else {
        p.setRate(ev.rate)
      }
      if (p.isPaused()) void p.play()
    }
    if (ev.type === 'seek') showToast(`Jumped to ${formatTime(expected)} (synced)`)
    window.setTimeout(() => { suppressBroadcast.current = false }, 900)
  }, [isEmbed, showToast])

  React.useEffect(() => { party.onRemoteSync.current = applyRemote }, [party.onRemoteSync, applyRemote])

  // Host heartbeat: periodic authoritative position while playing
  React.useEffect(() => {
    if (view !== 'watch' || !canControl || isEmbed) return
    const iv = window.setInterval(() => {
      const p = playerRef.current
      if (p && !p.isPaused()) sendControl({ type: 'sync', time: p.getTime(), playing: true, rate: p.getRate() })
    }, 5000)
    return () => window.clearInterval(iv)
  }, [view, canControl, isEmbed, sendControl])

  // Keep ?t= fresh for share links (cheap: every 10s + on pause/seek below)
  React.useEffect(() => {
    if (view !== 'watch') return
    const iv = window.setInterval(() => {
      const p = playerRef.current
      if (!p) return
      setShareTime(Math.floor(p.getTime()))
      const url = new URL(window.location.href)
      url.searchParams.set('t', String(Math.floor(p.getTime())))
      window.history.replaceState(null, '', url.toString())
    }, 10000)
    return () => window.clearInterval(iv)
  }, [view])

  const persistName = (v: string) => { setName(v); localStorage.setItem('shareware:name', v) }

  const saveSyncUrl = () => {
    const v = syncUrlInput.trim()
    try {
      if (v) localStorage.setItem('shareware:syncWsUrl', v)
      else localStorage.removeItem('shareware:syncWsUrl')
    } catch { /* storage unavailable */ }
    window.location.reload()
  }

  const enterWatch = (params: { room: string; fileId?: string | null; src?: string | null; title?: string | null; poster?: string | null }) => {
    persistName(name.trim() || 'Guest')
    setRoom(params.room)
    if (params.fileId !== undefined) setFileId(params.fileId)
    if (params.src !== undefined) setCustomSrc(params.src)
    if (params.title !== undefined) setSelectedTitle(params.title)
    setSelectedPoster(params.poster ?? null)
    setModeOverride(null)
    setStreamError(null)
    setView('watch')
    const url = new URL(window.location.href)
    url.searchParams.set('room', params.room)
    if (params.fileId) url.searchParams.set('file', params.fileId); else url.searchParams.delete('file')
    if (params.src) url.searchParams.set('src', params.src); else url.searchParams.delete('src')
    if (startAt > 0) url.searchParams.set('t', String(Math.floor(startAt)))
    window.history.pushState(null, '', url.toString())
    window.scrollTo({ top: 0 })
  }

  const goHome = () => {
    setView('home')
    setRoom(null)
    window.history.pushState(null, '', window.location.pathname)
  }

  const handleCreateDrive = () => {
    setHomeError(null)
    const yt = parseYouTube(driveInput)
    if (yt) {
      setPlayerStartAt(yt.start)
      enterWatch({ room: generateRoomCode(), fileId: null, src: youtubeWatchUrl(yt.videoId), title: 'YouTube video' })
      // Best-effort real title via oEmbed (non-blocking; falls back to generic)
      fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(youtubeWatchUrl(yt.videoId))}&format=json`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => { if (j?.title) setSelectedTitle(String(j.title)) })
        .catch(() => { /* keep generic title */ })
      return
    }
    const id = extractDriveFileId(driveInput)
    if (!id) {
      const direct = directMediaUrl(driveInput)
      if (direct) {
        let title = 'Direct stream'
        try { title = decodeURIComponent(direct.split('/').pop() || title) } catch { /* keep default */ }
        enterWatch({ room: generateRoomCode(), fileId: null, src: direct, title })
        return
      }
      setHomeError(isDriveUrl(driveInput)
        ? 'Could not find a file id in that Drive link. Paste the full share link (drive.google.com/file/d/…).'
        : 'Paste a YouTube link, a Google Drive link, or a direct video URL (.mp4/.webm/.m3u8) — or connect your Drive above.')
      return
    }
    enterWatch({ room: generateRoomCode(), fileId: id, src: null, title: null })
  }

  const handleSelectDriveFile = (file: DriveFileItem) => {
    setBrowserOpen(false)
    setLocalFile(null)
    if (localUrl) { URL.revokeObjectURL(localUrl); setLocalUrl(null) }
    enterWatch({ room: generateRoomCode(), fileId: file.id, src: null, title: file.name, poster: bigThumbnail(file, 1280) ?? null })
  }

  const handleConnectClick = () => {
    if (gdrive.needsSetup) { setConnectOpen(true); return }
    void gdrive.connect()
  }

  const handleJoin = () => {
    setHomeError(null)
    const raw = joinInput.trim()
    if (!raw) { setHomeError('Paste an invite link or room code.'); return }
    // Link?
    try {
      const u = new URL(raw)
      const r = u.searchParams.get('room')
      const f = u.searchParams.get('file') || extractDriveFileId(raw)
      const s = u.searchParams.get('src')
      if (r) { setPlayerStartAt(parseTimestamp(u.searchParams.get('t'))); enterWatch({ room: r.toUpperCase(), fileId: f, src: s }); return }
    } catch { /* not a URL */ }
    const code = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16)
    if (code.length < 4) { setHomeError('That doesn’t look like a room code or invite link.'); return }
    enterWatch({ room: code })
  }

  const handleLocalFile = (f: File | null) => {
    if (!f) return
    if (localUrl) URL.revokeObjectURL(localUrl)
    setLocalFile(f)
    setLocalUrl(URL.createObjectURL(f))
    enterWatch({ room: generateRoomCode(), fileId: null, src: null })
  }

  const switchMode = (next: SourceMode) => {
    const p = playerRef.current
    if (p) { const t = p.getTime(); setPlayerStartAt(t); setShareTime(Math.floor(t)) }
    setModeOverride(next)
    setStreamError(null)
  }

  // Owner's Drive token rides along only for this browser's player src (never
  // in share URLs) so private files range-stream smoothly through our proxy.
  const playerSrc = mode === 'proxy' && fileId
    ? driveProxyUrl(fileId) + (gdrive.token ? `?access_token=${encodeURIComponent(gdrive.token.value)}` : '')
    : mode === 'direct' && fileId ? driveDirectUrl(fileId)
    : mode === 'file' && localUrl ? localUrl
    : mode === 'custom' && customSrc ? customSrc
    : ''

  const shareUrl = React.useMemo(() => {
    const url = new URL(window.location.href)
    if (room) url.searchParams.set('room', room)
    if (fileId) url.searchParams.set('file', fileId)
    if (customSrc) url.searchParams.set('src', customSrc)
    if (shareTime > 0) url.searchParams.set('t', String(Math.floor(shareTime)))
    return url.toString()
  }, [room, fileId, customSrc, shareTime])

  const parsedDriveId = extractDriveFileId(driveInput)
  const parsedDirectUrl = parsedDriveId ? null : directMediaUrl(driveInput)
  const parsedYouTube = parsedDriveId ? null : parseYouTube(driveInput)
  const displayTitle = localFile?.name || selectedTitle || (customSrc ? (ytRef ? 'YouTube video' : 'Direct stream') : fileId ? 'Google Drive video' : 'Watch party')

  // ---------------------------------------------------------- HOME
  if (view === 'home') {
    return (
      <div className="min-h-screen">
        <Header dark={dark} toggleTheme={toggleTheme} />
        <main className="mx-auto w-full max-w-6xl px-4 pb-16">
          <section className="pt-10 pb-10 text-center sm:pt-16">
            <Badge variant="secondary" className="mb-4"><Clapperboard /> Watch together, in sync</Badge>
            <h1 className="mx-auto max-w-3xl text-4xl font-bold tracking-tight sm:text-5xl">
              Stream a Drive video with friends — <span className="text-red-600">perfectly in sync</span>
            </h1>
            <p className="mx-auto mt-4 max-w-2xl text-balance text-muted-foreground sm:text-lg">
              Connect your Google Drive to browse and pick a video, paste any video link, get a QR code, and everyone presses play together.
              Our server proxy range-streams the file like YouTube — instant start, smooth scrubbing — while the host’s play, pause and seeks stay locked to every screen.
            </p>
          </section>

          <div className="mb-8 grid gap-3 sm:grid-cols-2" role="tablist" aria-label="Choose a section">
            {([
              ['watch', MonitorPlay, '1 · Join Watch Party', 'Stream together in sync — play, pause and seek stay locked across every screen, with QR invites and chat.'],
              ['download', Download, '2 · Download Video', 'Save a video from any link to this device — Drive links, direct files, HLS streams, or your connected Drive.'],
            ] as const).map(([key, Icon, title, desc]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={section === key}
                onClick={() => setSection(key)}
                className={cn(
                  'rounded-xl border p-4 text-left shadow-sm transition hover:shadow-md',
                  section === key ? 'border-red-600 bg-red-600/5 ring-1 ring-red-600' : 'bg-card hover:border-red-600/40',
                )}
              >
                <span className="flex items-center gap-2 font-semibold">
                  <span className={cn('flex size-9 items-center justify-center rounded-lg', section === key ? 'bg-red-600 text-white' : 'bg-red-600/10 text-red-600')}>
                    <Icon className="size-5" />
                  </span>
                  {title}
                </span>
                <span className="mt-2 block text-sm text-muted-foreground">{desc}</span>
              </button>
            ))}
          </div>

          {homeError && (
            <div className="mx-auto mb-6 flex max-w-xl items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              <AlertTriangle className="size-4 shrink-0" /> {homeError}
            </div>
          )}

          {section === 'download' && (
            <DownloadVideo gdrive={gdrive} onConnectClick={() => setConnectOpen(true)} />
          )}
          <div className={section === 'download' ? 'hidden' : ''}>
          <div className="grid gap-5 lg:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><HardDrive className="size-5 text-red-600" /> 1 · Connect your Google Drive</CardTitle>
                <CardDescription>Sign in once (read-only) to browse your folders and pick any video — even private ones only you can see.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                {gdrive.connected ? (
                  <>
                    <div className="flex items-center gap-2 text-sm">
                      <span className="size-2 rounded-full bg-green-500" />
                      <span className="font-medium text-green-600">Connected</span>
                      <span className="text-muted-foreground">· sign-in refreshes hourly</span>
                    </div>
                    <Button className="w-full bg-red-600 hover:bg-red-500" size="lg" onClick={() => setBrowserOpen(true)}>
                      <FolderOpen /> Browse my videos
                    </Button>
                    {recentVideos.length > 0 && (
                      <div className="space-y-1 pt-1">
                        <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Recent</p>
                        {recentVideos.slice(0, 3).map((f) => (
                          <button key={f.id} type="button" onClick={() => handleSelectDriveFile(f)} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition hover:bg-muted">
                            <VideoThumbnail src={bigThumbnail(f, 320) ?? driveThumbnailUrl(f.id, 320)} className="h-8 w-14 shrink-0 rounded" />
                            <span className="min-w-0 flex-1 truncate text-sm">{f.name}</span>
                            <Play className="size-4 shrink-0 text-red-600" />
                          </button>
                        ))}
                      </div>
                    )}
                    <Button variant="ghost" className="w-full text-muted-foreground" onClick={gdrive.disconnect}>
                      <LogOut /> Disconnect Google Drive
                    </Button>
                  </>
                ) : (
                  <>
                    <Button className="w-full bg-red-600 hover:bg-red-500" size="lg" onClick={handleConnectClick} disabled={gdrive.connecting}>
                      {gdrive.connecting ? 'Connecting…' : <><CloudCheck /> Connect Google Drive</>}
                    </Button>
                    {gdrive.error && gdrive.error !== 'setup-required' && (
                      <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">{gdrive.error}</p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      Uses Google’s sign-in in your browser with read-only access — your password never touches this app, and files stream straight from Drive.
                      {gdrive.needsSetup && ' First time needs a free OAuth Client ID; the setup dialog walks you through it (or set PUBLIC_GOOGLE_CLIENT_ID in .env).'}
                    </p>
                    <Button variant="outline" className="w-full" onClick={() => setConnectOpen(true)}>
                      <HardDrive /> Setup &amp; how connecting works
                    </Button>
                  </>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Link2 className="size-5 text-red-600" /> 2 · Paste a video link</CardTitle>
                <CardDescription>A YouTube link (watch, shorts, youtu.be), a Drive share link (shared “Anyone with the link”), or a direct video URL hosted anywhere (.mp4, .webm, .m3u8…).</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="drive-url">Link to the video</Label>
                  <Input id="drive-url" placeholder="youtube.com/watch?v=… · drive.google.com/file/d/… or https://…/video.mp4" value={driveInput} onChange={(e) => setDriveInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleCreateDrive()} />
                </div>
                {parsedDriveId && (
                  <div className="flex items-center gap-3 rounded-lg border p-2">
                    <VideoThumbnail src={driveThumbnailUrl(parsedDriveId, 320)} className="h-12 w-20 shrink-0 rounded" />
                    <div className="min-w-0 text-xs">
                      <p className="font-medium text-green-600">Drive link looks good ✓</p>
                      <p className="truncate font-mono text-muted-foreground">{parsedDriveId}</p>
                    </div>
                  </div>
                )}
                {parsedDirectUrl && (
                  <div className="flex items-center gap-3 rounded-lg border p-3 text-xs">
                    <MonitorPlay className="size-5 shrink-0 text-green-600" />
                    <div className="min-w-0">
                      <p className="font-medium text-green-600">Direct stream detected ✓</p>
                      <p className="truncate font-mono text-muted-foreground">{parsedDirectUrl}</p>
                    </div>
                  </div>
                )}
                {parsedYouTube && (
                  <div className="flex items-center gap-3 rounded-lg border p-2">
                    <VideoThumbnail src={youtubeThumbnailUrl(parsedYouTube.videoId)} className="h-12 w-20 shrink-0 rounded" />
                    <div className="min-w-0 text-xs">
                      <p className="font-medium text-green-600">YouTube link detected ✓</p>
                      <p className="text-muted-foreground">Synced playback for everyone — only the room creator controls play, pause & seek.</p>
                      <p className="truncate font-mono text-muted-foreground">{parsedYouTube.videoId}</p>
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="display-name">Your display name</Label>
                  <Input id="display-name" placeholder="e.g. Alex" value={name} onChange={(e) => { setName(e.target.value) }} onBlur={() => persistName(name)} maxLength={32} />
                </div>
                <Button className="w-full bg-red-600 hover:bg-red-500" size="lg" onClick={handleCreateDrive}>
                  <Play /> Create watch room
                </Button>
                <Button variant="ghost" className="w-full text-muted-foreground" onClick={() => fileInputRef.current?.click()}>
                  <Upload /> Or play a local file (solo)
                </Button>
                <input ref={fileInputRef} type="file" accept="video/*,.mkv,.mov,.m4v" className="hidden" onChange={(e) => handleLocalFile(e.target.files?.[0] ?? null)} />
                <p className="text-center text-xs text-muted-foreground">
                  {proxyAvailable === false ? 'Server offline → Drive files open in Google’s own player (run `npm run server` for sync + custom player).' : 'Opens the theater with a QR invite for your friends.'}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><QrCode className="size-5 text-red-600" /> 3 · Join a room</CardTitle>
                <CardDescription>Paste an invite link or type the 6-letter room code from the QR screen.</CardDescription>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-2">
                  <Label htmlFor="join-input">Invite link or room code</Label>
                  <Input id="join-input" placeholder="ABC123 or https://…?room=ABC123" value={joinInput} onChange={(e) => setJoinInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleJoin()} />
                </div>
                <Button variant="outline" className="w-full" size="lg" onClick={handleJoin}><Users /> Join watch party</Button>
                <Separator />
                <div className="space-y-2">
                  <Label>No video handy?</Label>
                  <div className="flex flex-col gap-2">
                    <Button variant="ghost" className="justify-start" onClick={() => enterWatch({ room: generateRoomCode(), fileId: null, src: SAMPLE_HLS, title: 'Sample HLS stream' })}><Play /> Try the sample HLS stream</Button>
                    <Button variant="ghost" className="justify-start" onClick={() => enterWatch({ room: generateRoomCode(), fileId: null, src: SAMPLE_MP4, title: 'Sample MP4 stream' })}><Play /> Try the sample MP4 stream</Button>
                    <Button variant="ghost" className="justify-start" onClick={() => enterWatch({ room: generateRoomCode(), fileId: null, src: SAMPLE_YOUTUBE, title: 'YouTube — Big Buck Bunny' })}><Play /> Try a sample YouTube video</Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          </div>

          {gdrive.connected && recentVideos.length > 0 && (
            <section className="mt-8" aria-label="Recent Drive videos">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-lg font-semibold">Your recent Drive videos</h2>
                <Button variant="ghost" size="sm" onClick={() => setBrowserOpen(true)}><FolderOpen /> Browse all</Button>
              </div>
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                {recentVideos.map((f) => (
                  <button key={f.id} type="button" onClick={() => handleSelectDriveFile(f)} className="group overflow-hidden rounded-xl border bg-card text-left shadow-sm transition hover:shadow-md" aria-label={`Play ${f.name} in a watch room`}>
                    <span className="relative block aspect-video bg-black">
                      <VideoThumbnail src={bigThumbnail(f, 640) ?? driveThumbnailUrl(f.id, 640)} className="absolute inset-0 h-full w-full" />
                      <span className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition group-hover:opacity-100">
                        <span className="flex size-12 items-center justify-center rounded-full bg-red-600"><Play className="ml-0.5 size-5 fill-white text-white" /></span>
                      </span>
                      {f.videoMediaMetadata?.durationMillis && (
                        <span className="absolute right-2 bottom-2 rounded bg-black/75 px-1.5 py-0.5 text-xs font-medium text-white">{formatDurationMillis(f.videoMediaMetadata.durationMillis)}</span>
                      )}
                    </span>
                    <span className="block p-3">
                      <span className="line-clamp-2 text-sm font-medium">{f.name}</span>
                      <span className="mt-1 block text-xs text-muted-foreground">{[formatBytes(f.size), f.mimeType.split('/')[1]?.toUpperCase()].filter(Boolean).join(' · ')}</span>
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          <Card className="mt-8">
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><Zap className="size-5 text-red-600" /> Why it feels like YouTube</CardTitle>
              <CardDescription>Built for smooth, synced playback — not a choppy embedded player.</CardDescription>
            </CardHeader>
            <CardContent>
              <div className="grid gap-4 text-sm sm:grid-cols-2 lg:grid-cols-4">
                {[
                  ['Range-stream proxy', 'The server forwards byte-range requests from Drive, so the player buffers progressively, seeks instantly and shows a buffered bar — no downloading the whole file first.'],
                  ['Connect your Drive', 'Sign in read-only to browse folders, search, and play any video — including private files, streamed through the same smooth proxy.'],
                  ['Drift-corrected sync', 'Host heartbeat + server timestamps keep everyone within a fraction of a second (gentle rate-nudges instead of jarring seeks).'],
                  ['Zero-friction invites', 'QR code, copyable link and room codes. Friends join already synced to the current timestamp.'],
                ].map(([t, d]) => (
                  <div key={t}><p className="font-medium">{t}</p><p className="text-muted-foreground">{d}</p></div>
                ))}
              </div>
            </CardContent>
          </Card>

          <div className="mt-8 grid gap-3 text-center text-sm text-muted-foreground sm:grid-cols-3">
            <p className="rounded-lg border px-4 py-3"><ShieldCheck className="mx-auto mb-1 size-5 text-green-600" /> Files stay in Drive — nothing is re-uploaded or stored by this app.</p>
            <p className="rounded-lg border px-4 py-3"><Radio className="mx-auto mb-1 size-5 text-red-600" /> Keyboard: <kbd className="font-mono">space</kbd> play · <kbd className="font-mono">←/→</kbd> seek · <kbd className="font-mono">f</kbd> fullscreen · <kbd className="font-mono">0–9</kbd> jump</p>
            <p className="rounded-lg border px-4 py-3"><Globe className="mx-auto mb-1 size-5 text-sky-600" /> Live at <span className="font-mono">shareware.suvhida.com</span> — share the QR or link and friends anywhere can join your watch party instantly.</p>
          </div>
          </div>
        </main>
        <GoogleConnectDialog open={connectOpen} onOpenChange={setConnectOpen} gdrive={gdrive} />
        <GoogleDriveBrowser open={browserOpen} onOpenChange={setBrowserOpen} gdrive={gdrive} onSelect={handleSelectDriveFile} />
      </div>
    )
  }

  // ---------------------------------------------------------- WATCH
  const connected = party.status === 'connected'
  const syncBadge = isEmbed ? (
    <Badge variant="secondary" className="ml-2 bg-black/60 text-white">Google player · sync limited</Badge>
  ) : connected ? (
    <Badge className="ml-2 bg-green-600 text-white hover:bg-green-600"><Radio className="size-3" /> {party.isHost || party.controlMode === 'anyone' ? 'You control sync' : 'Synced to host'} · {latencyMs}ms</Badge>
  ) : (
    <Badge variant="secondary" className="ml-2 bg-black/60 text-white">Solo playback</Badge>
  )

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur">
        <div className="mx-auto flex h-14 w-full max-w-[1600px] items-center gap-2 px-3 sm:px-4">
          <Button variant="ghost" size="sm" onClick={goHome}><ArrowLeft /> <span className="hidden sm:inline">Home</span></Button>
          <Logo />
          {room && <Badge variant="outline" className="ml-1 font-mono">Room {room}</Badge>}
          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <span className={cn('hidden items-center gap-1.5 text-xs sm:flex', connected ? 'text-green-600' : 'text-muted-foreground')} title={connected ? 'Sync server connected' : 'Sync server offline — run npm run server'}>
              {connected ? <Wifi className="size-4" /> : <WifiOff className="size-4" />}
              {connected ? 'Live sync' : 'Server offline'}
            </span>
            <MemberAvatars members={party.members.length ? party.members : [{ name: name || 'Guest' }]} />
            <Dialog>
              <DialogTrigger asChild><Button size="sm" className="bg-red-600 hover:bg-red-500"><Share2 /> <span className="hidden sm:inline">Share / QR</span><span className="sm:hidden">Share</span></Button></DialogTrigger>
              <DialogContent className="max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>Invite friends to this room</DialogTitle>
                  <DialogDescription>They join at the exact same timestamp. Keep this tab open on the same Wi-Fi (or use a public URL) so phones can reach the room.</DialogDescription>
                </DialogHeader>
                <SharePanel shareUrl={shareUrl} room={room} />
              </DialogContent>
            </Dialog>
            <Button variant="ghost" size="icon" onClick={toggleTheme} aria-label="Toggle theme">{dark ? <Sun /> : <Moon />}</Button>
          </div>
        </div>
      </header>

      <main className={cn('mx-auto w-full px-3 py-4 sm:px-4', theater ? 'max-w-[1800px]' : 'max-w-[1600px]')}>
        {!connected && view === 'watch' && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <p>
              <strong>Sync server offline.</strong> Playback works solo. Locally start it with{' '}
              <code className="rounded bg-muted px-1 font-mono text-xs">npm run server</code> (port 3001) and reload. On static hosting
              (Cloudflare Pages), deploy the sync worker in <code className="rounded bg-muted px-1 font-mono text-xs">cloudflare/</code> and set{' '}
              <code className="rounded bg-muted px-1 font-mono text-xs">PUBLIC_SYNC_WS_URL</code> to its <span className="font-mono">wss://</span> origin, then rebuild —
              friends will then join with chat, presence and frame-synced controls.
              <span className="mt-1 block font-mono text-[11px] opacity-80">Trying: {syncWsUrl(room || '', name || 'Guest')} — or paste your worker URL in Room tab → Sync server URL.</span>
              {localFile && ' Note: a local file can’t be shared — upload it to Drive (Anyone-with-link) so friends can stream the same file.'}
            </p>
          </div>
        )}
        {mode === 'file' && localFile && connected && (
          <div className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-700 dark:text-amber-400">
            You’re playing a local file — friends can chat and sync controls, but they need the same file from Drive to see video.
          </div>
        )}
        {isEmbed && fileId && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border px-4 py-2.5 text-sm text-muted-foreground">
            <MonitorPlay className="size-4" />
            <span className="min-w-0 flex-1">Google’s embed player is smooth but can’t be remote-controlled, so play/pause sync is limited. Switch to <strong className="text-foreground">Server stream</strong> for full sync + custom controls.</span>
            {proxyAvailable && <Button size="sm" onClick={() => switchMode('proxy')}>Use server stream</Button>}
          </div>
        )}
        {streamError && mode !== 'embed' && (
          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-sm text-destructive">
            <AlertTriangle className="size-4" /> <span className="min-w-0 flex-1">{streamError}</span>
            {fileId && <Button size="sm" variant="outline" onClick={() => switchMode('embed')}>Switch to Google player</Button>}
          </div>
        )}
        {mode === 'proxy' && fileId && gdrive.token && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-4 py-2.5 text-sm text-sky-800 dark:text-sky-300">
            <CloudCheck className="mt-0.5 size-4 shrink-0" />
            <p>
              Playing from <strong>your connected Google Drive</strong>. Your sign-in token is sent only to this server to stream the file — it never appears in share links.
              Friends joining this room need access to this file too: share it with them in Drive, or set “Anyone with the link”, or they can connect their own Drive.
            </p>
          </div>
        )}

        <div className={cn('grid gap-4', theater ? 'xl:grid-cols-[1fr_340px]' : 'xl:grid-cols-[minmax(0,1fr)_360px]')}>
          <section className="min-w-0">
            <div className="relative overflow-hidden rounded-xl bg-black shadow-xl ring-1 ring-black/20">
              {isEmbed && fileId ? (
                <div className="aspect-video w-full">
                  <iframe
                    key={drivePreviewUrl(fileId)}
                    src={drivePreviewUrl(fileId)}
                    title={displayTitle}
                    className="h-full w-full"
                    allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
                    allowFullScreen
                  />
                </div>
              ) : mode === 'youtube' && ytRef ? (
                <YouTubePlayer
                  key={`youtube-${ytRef.videoId}-${playerStartAt}`}
                  ref={playerRef}
                  videoId={ytRef.videoId}
                  startAt={playerStartAt}
                  badge={syncBadge}
                  onPlay={() => { broadcast('play'); setShareTime(Math.floor(playerRef.current?.getTime() ?? 0)) }}
                  onPause={() => { broadcast('pause'); const t = Math.floor(playerRef.current?.getTime() ?? 0); setShareTime(t);
                    const url = new URL(window.location.href); url.searchParams.set('t', String(t)); window.history.replaceState(null, '', url.toString()) }}
                  onSeeked={(t) => { broadcast('seek'); setShareTime(Math.floor(t)) }}
                  onRateChange={() => broadcast('rate')}
                  onError={(m) => setStreamError(m)}
                />
              ) : playerSrc ? (
                <Player
                  key={`${mode}-${fileId ?? customSrc ?? localUrl ?? 'local'}-${playerStartAt}`}
                  ref={playerRef}
                  src={playerSrc}
                  title={displayTitle}
                  poster={selectedPoster || (fileId ? driveThumbnailUrl(fileId) : undefined)}
                  startAt={playerStartAt}
                  badge={syncBadge}
                  onPlay={() => { broadcast('play'); setShareTime(Math.floor(playerRef.current?.getTime() ?? 0)) }}
                  onPause={() => { broadcast('pause'); const t = Math.floor(playerRef.current?.getTime() ?? 0); setShareTime(t);
                    const url = new URL(window.location.href); url.searchParams.set('t', String(t)); window.history.replaceState(null, '', url.toString()) }}
                  onSeeked={(t) => { broadcast('seek'); setShareTime(Math.floor(t)) }}
                  onRateChange={() => broadcast('rate')}
                  onError={(m) => setStreamError(m)}
                />
              ) : (
                <div className="flex aspect-video w-full items-center justify-center px-6 text-center text-sm text-white/70">
                  No video source in this room yet. If you joined with just a room code, ask the host to share the invite link (it contains the Drive file).
                </div>
              )}
              {/* Floating reactions */}
              <div className="pointer-events-none absolute right-4 bottom-24 z-10 flex flex-col items-end gap-1">
                {party.reactions.map((r) => (
                  <span key={r.id} className="animate-bounce rounded-full bg-black/55 px-2.5 py-1 text-lg shadow-lg backdrop-blur-sm">{r.emoji} <span className="align-middle text-[10px] text-white/80">{r.name}</span></span>
                ))}
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-2">
              <h2 className="min-w-0 flex-1 truncate text-base font-semibold sm:text-lg">{displayTitle}</h2>
              {fileId && !localFile && (
                <div className="flex overflow-hidden rounded-lg border" role="tablist" aria-label="Stream source">
                  {([
                    ['proxy', 'Server stream', !proxyAvailable],
                    ['embed', 'Google player', false],
                    ['direct', 'Direct file', false],
                  ] as [SourceMode, string, boolean][]).map(([m, label, disabled]) => (
                    <button
                      key={m} type="button" disabled={disabled} onClick={() => switchMode(m)}
                      className={cn('px-3 py-1.5 text-xs font-medium transition sm:text-sm', mode === m ? 'bg-red-600 text-white' : 'bg-muted/60 hover:bg-muted', disabled && 'cursor-not-allowed opacity-40')}
                      title={disabled ? 'Run npm run server to enable' : label}
                    >{label}</button>
                  ))}
                </div>
              )}
              <Button variant="outline" size="sm" onClick={() => setTheater((v) => !v)}>{theater ? 'Default view' : 'Theater mode'}</Button>
            </div>

            <p className="mt-1 text-sm text-muted-foreground">
              {isEmbed
                ? 'Google player: use its own controls. Chat + reactions still sync when the server is running.'
                : connected
                  ? party.canControl
                    ? 'You’re driving playback — play, pause, seek and speed changes sync to everyone instantly.'
                    : 'The host drives playback. Your screen follows automatically (tiny speed nudges keep you in sync).'
                  : 'Solo mode. Shortcuts: space play/pause · J/L ±10s · arrows seek/volume · F fullscreen · I PiP · 0–9 jump.'}
            </p>
          </section>

          <aside className="min-w-0">
            <Tabs defaultValue="chat" className="flex h-full flex-col rounded-xl border bg-card shadow-sm">
              <div className="border-b px-3 pt-3">
                <TabsList className="w-full">
                  <TabsTrigger value="chat" className="flex-1"><MessageSquare /> Chat</TabsTrigger>
                  <TabsTrigger value="share" className="flex-1"><QrCode /> Share & QR</TabsTrigger>
                  <TabsTrigger value="room" className="flex-1"><Users /> Room</TabsTrigger>
                </TabsList>
              </div>

              <TabsContent value="chat" className="m-0 flex min-h-0 flex-1 flex-col">
                <ChatPanel chat={party.chat} members={party.members} myName={name || 'Guest'} onSend={party.sendChat} onReaction={party.sendReaction} connected={connected} />
              </TabsContent>

              <TabsContent value="share" className="m-0 max-h-[560px] overflow-y-auto p-0">
                <div className="p-0 [&>*]:rounded-none [&>*]:border-0 [&>*]:shadow-none">
                  <SharePanel shareUrl={shareUrl} room={room} />
                </div>
              </TabsContent>

              <TabsContent value="room" className="m-0 p-4">
                <div className="space-y-4">
                  <div>
                    <p className="mb-2 text-sm font-medium">Watching now ({party.members.length || 1})</p>
                    <ul className="space-y-2">
                      {(party.members.length ? party.members : [{ id: 'me', name: name || 'Guest', isHost: party.isHost, color: '' }]).map((m) => (
                        <li key={m.id} className="flex items-center gap-2 text-sm">
                          <span className={cn('flex size-7 items-center justify-center rounded-full text-[10px] font-bold text-white', 'color' in m && m.color ? m.color : 'bg-red-500')}>
                            {m.name.slice(0, 2).toUpperCase()}
                          </span>
                          <span className="font-medium">{m.name}{m.id === party.myId ? ' (you)' : ''}</span>
                          {'isHost' in m && m.isHost && <Badge variant="secondary">Host</Badge>}
                          {connected && <span className="ml-auto size-2 rounded-full bg-green-500" />}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <Separator />
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <Label htmlFor="control-mode" className="text-sm font-medium">Anyone can control</Label>
                      <p className="text-xs text-muted-foreground">Off = only the host’s play/pause/seek syncs. On = anyone’s controls drive the room.</p>
                    </div>
                    <Switch
                      id="control-mode"
                      checked={party.controlMode === 'anyone'}
                      disabled={!party.isHost || !connected}
                      onCheckedChange={(v) => party.setControlMode(v ? 'anyone' : 'host')}
                    />
                  </div>
                  {!party.isHost && connected && <p className="text-xs text-muted-foreground">Only the host can change this setting.</p>}
                  <Separator />
                  <div className="space-y-2">
                    <Label htmlFor="room-name">Your display name</Label>
                    <div className="flex gap-2">
                      <Input id="room-name" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => persistName(name)} placeholder="Guest" maxLength={32} />
                      <Button variant="outline" size="sm" onClick={() => { persistName(name); showToast('Name saved — rejoin (Leave) to apply it in the room'); }}>Save</Button>
                    </div>
                    <p className="text-xs text-muted-foreground">Sync latency: {connected ? `${latencyMs} ms` : '—'} · Server: {connected ? 'connected' : 'offline'}</p>
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="sync-url">Sync server URL</Label>
                    <div className="flex gap-2">
                      <Input id="sync-url" value={syncUrlInput} onChange={(e) => setSyncUrlInput(e.target.value)} placeholder="wss://shareware-sync.<account>.workers.dev" className="font-mono text-xs" />
                      <Button variant="outline" onClick={saveSyncUrl}>Save</Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Static hosting (Cloudflare Pages)? Paste your sync worker URL here — no rebuild needed, the room reloads and reconnects.
                      Blank = auto-detect (sync subdomain / same-origin). Current: <span className="font-mono">{configuredSyncBase() ?? new URL(syncWsUrl(room || '', name || 'Guest')).origin}</span>
                    </p>
                  </div>
                  <Button variant="destructive" className="w-full" onClick={goHome}>Leave room</Button>
                </div>
              </TabsContent>
            </Tabs>
          </aside>
        </div>
      </main>

      <TooltipProvider>
        <div className="pointer-events-none fixed bottom-4 left-1/2 z-50 -translate-x-1/2" aria-live="polite">
          {toast && <p className="rounded-full bg-foreground px-4 py-2 text-sm font-medium text-background shadow-xl">{toast}</p>}
        </div>
      </TooltipProvider>
    </div>
  )
}

function Logo() {
  return (
    <span className="flex items-center gap-2 font-bold whitespace-nowrap">
      <span className="flex size-8 items-center justify-center rounded-lg bg-red-600 text-white"><Play className="ml-0.5 size-4 fill-white" /></span>
      Shareware
    </span>
  )
}

function Header({ dark, toggleTheme }: { dark: boolean; toggleTheme: () => void }) {
  return (
    <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur">
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center px-4">
        <Logo />
        <span className="ml-3 hidden text-sm text-muted-foreground sm:inline">Drive watch parties with QR invites</span>
        <Button variant="ghost" size="icon" className="ml-auto" onClick={toggleTheme} aria-label="Toggle theme">{dark ? <Sun /> : <Moon />}</Button>
      </div>
    </header>
  )
}
