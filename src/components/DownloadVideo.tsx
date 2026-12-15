import * as React from 'react'
import {
  Download, Link2, FolderOpen, AlertTriangle, Check, X, Loader2,
  FileVideo, CloudCheck, ServerOff, Play,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { GoogleDriveBrowser } from '@/components/GoogleDriveBrowser'
import type { GoogleDriveState } from '@/hooks/useGoogleDrive'
import { formatBytes, type DriveFileItem } from '@/lib/googleDrive'
import {
  classifyLink, driveDownloadEndpoint, driveInfoEndpoint, urlDownloadEndpoint,
  urlInfoEndpoint, siteInfoEndpoint, siteDownloadEndpoint, directFallbackHref,
  guessFilename, triggerSave, triggerAnchorDownload, formatDurationSec,
  configuredDownloadApiBase,
  BLOB_LIMIT_BYTES,
  type DownloadTarget, type DownloadInfo,
} from '@/lib/download'
import VideoThumbnail from '@/components/VideoThumbnail'
import { cn } from '@/lib/utils'

interface SavedItem { filename: string; size?: number; at: number }

type Phase = 'idle' | 'resolving' | 'ready' | 'downloading' | 'done' | 'error'

const SAMPLE_HLS = 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8'
const SAMPLE_MP4 = 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4'
const SAMPLE_YOUTUBE = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'

function sanitizeTitle(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim() || 'video'
}

export default function DownloadVideo({
  gdrive, onConnectClick,
}: { gdrive: GoogleDriveState; onConnectClick: () => void }) {
  const [input, setInput] = React.useState('')
  const [phase, setPhase] = React.useState<Phase>('idle')
  const [info, setInfo] = React.useState<DownloadInfo | null>(null)
  const [target, setTarget] = React.useState<DownloadTarget | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [progress, setProgress] = React.useState<{ received: number; total?: number }>({ received: 0 })
  const [saved, setSaved] = React.useState<SavedItem[]>([])
  const [browserOpen, setBrowserOpen] = React.useState(false)
  const [selectedFormat, setSelectedFormat] = React.useState('720')
  const [dlApiInput, setDlApiInput] = React.useState(() => configuredDownloadApiBase())
  const abortRef = React.useRef<AbortController | null>(null)

  const endpointFor = React.useCallback((t: DownloadTarget, formatId?: string, title?: string) =>
    t.kind === 'drive'
      ? driveDownloadEndpoint(t.fileId, gdrive.token?.value)
      : t.kind === 'site'
        ? siteDownloadEndpoint(t.url, formatId || '720', title)
        : urlDownloadEndpoint(t.url),
  [gdrive.token])

  const probe = async (raw: string) => {
    setError(null); setInfo(null); setProgress({ received: 0 })
    const classified = classifyLink(raw)
    if (classified.kind === 'invalid') {
      setPhase('error')
      setError('Paste a valid link: a YouTube/Vimeo page link, a Google Drive share link, a direct video file URL (.mp4, .webm, .mov…), or an .m3u8 HLS stream URL.')
      return
    }
    const t: DownloadTarget = classified.kind === 'drive'
      ? { kind: 'drive', fileId: classified.fileId }
      : classified.kind === 'site'
        ? { kind: 'site', url: classified.url }
        : { kind: 'url', url: classified.url }
    setTarget(t)
    setPhase('resolving')
    const fetchInfo = async (endpoint: string) => {
      // Timeout so a blocked/unreachable download server can't hang the UI
      // forever. Site probes can legitimately take minutes: the free-tier
      // server may be waking up (~1 min) and YouTube checks fall back
      // through several player clients server-side (~2 min when blocked).
      const ctrl = new AbortController()
      const timer = window.setTimeout(() => ctrl.abort(), 240_000)
      let res: Response
      try {
        res = await fetch(endpoint, { signal: ctrl.signal })
      } finally {
        window.clearTimeout(timer)
      }
      // Static hosts (Cloudflare Pages/Workers SPA fallback) answer /api/*
      // with index.html (HTTP 200, text/html) — that means NO download
      // server is reachable at this origin, not a real probe result.
      const ct = res.headers.get('content-type') || ''
      if (!ct.includes('application/json')) throw new Error('non-json-response')
      const body = await res.json().catch(() => null) as (DownloadInfo & { error?: string }) | null
      return { res, body }
    }
    const applyInfo = (body: DownloadInfo) => {
      setInfo(body)
      if (body.type === 'site' && body.options?.length) {
        setSelectedFormat(body.options.some((o) => o.id === '720') ? '720' : body.options[0].id)
      }
      setPhase('ready')
    }
    try {
      if (t.kind === 'site') {
        const { res, body } = await fetchInfo(siteInfoEndpoint(t.url))
        if (!res.ok || !body || body.error) {
          setPhase('error')
          setError(body?.error || `Could not read that page (HTTP ${res.status}).`)
          return
        }
        applyInfo(body)
        return
      }
      const endpoint = t.kind === 'drive' ? driveInfoEndpoint(t.fileId, gdrive.token?.value) : urlInfoEndpoint(t.url)
      const { res, body } = await fetchInfo(endpoint)
      if (!res.ok || !body || body.error) {
        // A generic web page might still be a video page yt-dlp understands.
        if (t.kind === 'url' && res.status === 422) {
          const site = await fetchInfo(siteInfoEndpoint(t.url))
          if (site.res.ok && site.body && !site.body.error) {
            setTarget({ kind: 'site', url: t.url })
            applyInfo(site.body)
            return
          }
        }
        setPhase('error')
        setError(body?.error || `Could not read that link (HTTP ${res.status}). Check the link and try again.`)
        return
      }
      applyInfo(body)
    } catch (e) {
      if (t.kind === 'site') {
        setPhase('error')
        const base = configuredDownloadApiBase() || 'the site origin'
        if ((e as Error)?.message === 'non-json-response') {
          setError(`Site downloads run on the separate Shareware download server (yt-dlp) — ${base} answered like a web page, not the download server. On the live site the default is https://shareware-downloads-448h.onrender.com. Locally, run \`npm run server\` and set its URL in “Download server” below.`)
        } else if ((e as Error)?.name === 'AbortError') {
          setError('The download server took too long to respond — it may be waking up (free hosting can take ~1 minute) or the site is blocking extraction (YouTube often blocks datacenter IPs). Wait a moment and try again.')
        } else {
          setError(`Couldn’t reach the download server at ${base}. Check the “Download server” URL below, then try again. Locally, run \`npm run server\` first.`)
        }
        return
      }
      // Server unreachable (e.g. web-only dev mode): offer a direct browser download instead.
      setInfo({ type: 'file', filename: guessFilename(t), serverOffline: true })
      setPhase('ready')
    }
  }

  const finishSaved = (filename: string, size?: number) => {
    setSaved((s) => [{ filename, size, at: Date.now() }, ...s].slice(0, 8))
    setPhase('done')
  }

  const startDownload = async () => {
    if (!target || !info) return
    setError(null)
    const selectedOption = info.type === 'site' ? info.options?.find((o) => o.id === selectedFormat) : undefined
    const saveFilename = info.type === 'site'
      ? `${sanitizeTitle(info.title || 'video')}.${selectedOption?.ext || 'mp4'}`
      : info.filename
    if (info.serverOffline) {
      if (target.kind === 'site') {
        setPhase('error')
        setError('Site downloads (YouTube etc.) need the download server running with yt-dlp — it isn’t reachable right now. On the live site it’s the Render server (see “Download server” below); locally run `npm run server`, then try again.')
        return
      }
      triggerAnchorDownload(directFallbackHref(target))
      finishSaved(saveFilename, info.size)
      return
    }
    const endpoint = endpointFor(target, selectedFormat, info.title)
    const effectiveSize = info.size ?? selectedOption?.size
    // Very large files: let the browser stream straight to disk (no RAM blob).
    if (effectiveSize && effectiveSize > BLOB_LIMIT_BYTES) {
      triggerAnchorDownload(endpoint)
      finishSaved(saveFilename, effectiveSize)
      return
    }
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setPhase('downloading')
    setProgress({ received: 0, total: effectiveSize })
    try {
      const res = await fetch(endpoint, { signal: ctrl.signal })
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(body?.error || `Download failed (HTTP ${res.status})`)
      }
      const totalHeader = Number(res.headers.get('content-length')) || undefined
      const total = totalHeader || effectiveSize
      const reader = res.body.getReader()
      const parts: BlobPart[] = []
      let received = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        parts.push(value as BlobPart)
        received += value.byteLength
        setProgress({ received, total })
      }
      const blob = new Blob(parts, { type: info.contentType || (info.type === 'hls' ? 'video/mp2t' : info.type === 'site' && selectedFormat === 'mp3' ? 'audio/mpeg' : info.type === 'site' && selectedFormat === 'audio' ? 'audio/mp4' : 'video/mp4') })
      triggerSave(blob, saveFilename)
      finishSaved(saveFilename, blob.size)
    } catch (e) {
      if ((e as Error).name === 'AbortError') {
        setPhase('ready')
        setProgress({ received: 0 })
        return
      }
      setPhase('error')
      setError(e instanceof Error ? e.message : 'Download failed.')
    } finally {
      abortRef.current = null
    }
  }

  const cancelDownload = () => abortRef.current?.abort()

  const downloadDriveFile = (file: DriveFileItem) => {
    setBrowserOpen(false)
    if (!gdrive.token) {
      setPhase('error')
      setError('Your Drive sign-in expired — reconnect Google Drive, then pick the file again.')
      return
    }
    setTarget({ kind: 'drive', fileId: file.id })
    setInput(file.webViewLink || file.name)
    setInfo({
      type: 'file',
      filename: file.name,
      size: file.size ? Number(file.size) : undefined,
      contentType: file.mimeType,
    })
    setError(null)
    setPhase('ready')
    setProgress({ received: 0 })
  }

  const pct = progress.total ? Math.min(100, Math.round((progress.received / progress.total) * 100)) : null
  const metaParts = [
    info?.size ? formatBytes(String(info.size)) : '',
    info?.durationSec ? formatDurationSec(info.durationSec) : '',
    info?.segments ? `${info.segments} segments` : '',
  ].filter(Boolean)
  const selectedOption = info?.type === 'site' ? info.options?.find((o) => o.id === selectedFormat) : undefined
  const displayFilename = info?.type === 'site'
    ? `${sanitizeTitle(info.title || info.filename.replace(/\.[^.]+$/, '') || 'video')}.${selectedOption?.ext || 'mp4'}`
    : info?.filename

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Download className="size-5 text-red-600" /> Download a video from any link</CardTitle>
          <CardDescription>
            Paste a YouTube/Vimeo link, a Google Drive share link, a direct video file URL (.mp4 / .webm / .mov), an HLS (.m3u8) stream —
            or pick a file from your connected Drive. HLS streams are merged server-side into a single .ts video file.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            className="flex flex-col gap-2 sm:flex-row"
            onSubmit={(e) => { e.preventDefault(); void probe(input) }}
          >
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="https://www.youtube.com/watch?v=… · https://…/video.mp4 · https://…/stream.m3u8 · drive.google.com/file/d/…"
                className="pl-9 font-mono text-xs sm:text-sm"
                aria-label="Video link"
              />
            </div>
            <Button type="submit" className="bg-red-600 hover:bg-red-500" disabled={phase === 'resolving' || phase === 'downloading'}>
              {phase === 'resolving' ? <Loader2 className="animate-spin" /> : <Download />}
              {phase === 'resolving' ? 'Checking link…' : 'Get download'}
            </Button>
          </form>

          <div className="flex flex-wrap gap-2">
            {gdrive.connected ? (
              <Button variant="outline" size="sm" onClick={() => setBrowserOpen(true)}>
                <FolderOpen /> Download from your Drive
              </Button>
            ) : (
              <Button variant="outline" size="sm" onClick={onConnectClick}>
                <CloudCheck /> Connect Drive to download private files
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => setInput(SAMPLE_HLS)}><Play /> Fill sample HLS</Button>
            <Button variant="ghost" size="sm" onClick={() => setInput(SAMPLE_MP4)}><Play /> Fill sample MP4</Button>
            <Button variant="ghost" size="sm" onClick={() => setInput(SAMPLE_YOUTUBE)}><Play /> Fill sample YouTube</Button>
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" /> <span>{error}</span>
            </div>
          )}

          {info && (phase === 'ready' || phase === 'downloading' || phase === 'done') && (
            <div className="space-y-3 rounded-xl border bg-muted/30 p-4">
              <div className="flex items-start gap-3">
                {info.type === 'site' && info.thumbnail ? (
                  <VideoThumbnail src={info.thumbnail} className="h-11 w-20 shrink-0 rounded-lg" />
                ) : (
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-red-600/10 text-red-600"><FileVideo className="size-6" /></span>
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium" title={displayFilename}>{info.type === 'site' && info.title ? info.title : displayFilename}</p>
                  <div className="mt-1 flex flex-wrap gap-1.5">
                    <Badge variant="secondary">{info.type === 'hls' ? 'HLS stream → .ts' : info.type === 'site' ? info.platform || 'Web video' : 'Video file'}</Badge>
                    {info.type === 'site' && selectedOption && <Badge variant="outline">{selectedOption.label}</Badge>}
                    {metaParts.map((m) => <Badge key={m} variant="outline">{m}</Badge>)}
                    {info.serverOffline && <Badge variant="destructive"><ServerOff className="size-3" /> Server offline — direct download</Badge>}
                  </div>
                </div>
              </div>

              {info.type === 'site' && info.options && info.options.length > 0 && (
                <fieldset>
                  <legend className="mb-2 text-sm font-medium">Choose format</legend>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
                    {info.options.map((o) => {
                      const active = o.id === selectedFormat
                      return (
                        <button
                          key={o.id}
                          type="button"
                          aria-pressed={active}
                          disabled={phase === 'downloading'}
                          onClick={() => setSelectedFormat(o.id)}
                          className={cn(
                            'rounded-lg border px-3 py-2 text-left text-sm transition-colors disabled:opacity-50',
                            active ? 'border-red-600 bg-red-600/10' : 'bg-background hover:border-red-600/50',
                          )}
                        >
                          <span className="block font-medium">{o.label}</span>
                          <span className="block text-xs text-muted-foreground">
                            .{o.ext}{o.size ? ` · ~${formatBytes(String(o.size))}` : ''}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </fieldset>
              )}

              {info.serverOffline && (
                <p className="text-xs text-muted-foreground">
                  The stream server isn’t reachable, so we can’t proxy this download (run <span className="font-mono">npm run server</span> for big/private files).
                  The button below downloads straight from the source — works for public files; large Drive files may open Google’s download page instead.
                </p>
              )}

              {(phase === 'downloading' || phase === 'done') && (
                <div className="space-y-1.5">
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className={cn('h-full rounded-full bg-red-600 transition-all', phase === 'done' && 'bg-green-600')}
                      style={{ width: phase === 'done' ? '100%' : pct != null ? `${pct}%` : '45%' }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {phase === 'done'
                      ? `Saved ${displayFilename}${progress.received ? ` (${formatBytes(String(progress.received))})` : ''} — check your downloads folder.`
                      : `Downloading… ${formatBytes(String(progress.received))}${progress.total ? ` of ${formatBytes(String(progress.total))} (${pct ?? 0}%)` : ''}`}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                {phase !== 'downloading' && phase !== 'done' && (
                  <Button className="bg-red-600 hover:bg-red-500" onClick={() => void startDownload()}>
                    <Download /> {info.type === 'site' ? `Download ${selectedOption?.ext.toUpperCase() || 'MP4'}` : 'Download now'}
                  </Button>
                )}
                {phase === 'downloading' && (
                  <Button variant="destructive" onClick={cancelDownload}><X /> Cancel</Button>
                )}
                {phase === 'done' && (
                  <Button variant="outline" onClick={() => { setPhase('ready'); setProgress({ received: 0 }) }}>
                    <Download /> Download again
                  </Button>
                )}
              </div>
            </div>
          )}

          {saved.length > 0 && (
            <>
              <Separator />
              <div>
                <p className="mb-2 text-sm font-medium">Downloaded this session</p>
                <ul className="space-y-1.5">
                  {saved.map((s, i) => (
                    <li key={`${s.at}-${i}`} className="flex items-center gap-2 text-sm">
                      <Check className="size-4 shrink-0 text-green-600" />
                      <span className="min-w-0 flex-1 truncate">{s.filename}</span>
                      <span className="text-xs text-muted-foreground">{s.size ? `${formatBytes(String(s.size))} · ` : ''}{new Date(s.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}

          <div className="space-y-2">
            <Label htmlFor="download-server">Download server URL (optional)</Label>
            <div className="flex gap-2">
              <Input
                id="download-server"
                value={dlApiInput}
                onChange={(e) => setDlApiInput(e.target.value)}
                placeholder="https://your-server.example — blank = this site"
                className="font-mono text-xs"
              />
              <Button
                variant="outline"
                onClick={() => {
                  const v = dlApiInput.trim()
                  try {
                    if (v) localStorage.setItem('shareware:downloadApiUrl', v)
                    else localStorage.removeItem('shareware:downloadApiUrl')
                  } catch { /* storage unavailable */ }
                  if (input.trim()) void probe(input)
                }}
              >
                Save
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              YouTube/Instagram downloads run on the separate Shareware download server (yt-dlp) — static hosting (Cloudflare) can’t run it. On the live site this is already set to the deployed Render server; to use your own instead, paste its URL (e.g. <span className="font-mono">http://localhost:3001</span> from <span className="font-mono">npm run server</span>) and save. Current: <span className="font-mono">{configuredDownloadApiBase() || 'same-origin'}</span>
            </p>
          </div>

          <p className="text-xs text-muted-foreground">
            Supported: YouTube/Vimeo/etc. page links (via yt-dlp on the server) · Google Drive links &amp; your connected Drive · direct .mp4/.webm/.mov links · HLS .m3u8 streams (saved as .ts).
            Only download videos you own or have permission to download.
          </p>
        </CardContent>
      </Card>

      <GoogleDriveBrowser
        open={browserOpen}
        onOpenChange={setBrowserOpen}
        gdrive={gdrive}
        onSelect={downloadDriveFile}
        mode="download"
      />
    </div>
  )
}
