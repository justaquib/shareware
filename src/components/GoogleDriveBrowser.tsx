import * as React from 'react'
import {
  Folder, Play, Search, ChevronRight, ExternalLink, RefreshCw, Loader2,
  CloudOff, Film, KeyRound, Check, Download,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { driveThumbnailUrl } from '@/lib/drive'
import VideoThumbnail from '@/components/VideoThumbnail'
import {
  listDriveFiles, isFolder, isVideo, formatBytes, formatDurationMillis,
  formatModified, bigThumbnail, DriveApiError, type DriveFileItem,
} from '@/lib/googleDrive'
import type { GoogleDriveState } from '@/hooks/useGoogleDrive'
import { cn } from '@/lib/utils'

// ---------------------------------------------------------------------------
// Connect dialog: explains the one-time OAuth client-id setup, then connects.
// ---------------------------------------------------------------------------
export function GoogleConnectDialog({
  open, onOpenChange, gdrive,
}: { open: boolean; onOpenChange: (v: boolean) => void; gdrive: GoogleDriveState }) {
  const [idInput, setIdInput] = React.useState(gdrive.clientId)
  const setupNeeded = gdrive.needsSetup || gdrive.error === 'setup-required'

  React.useEffect(() => { if (open) setIdInput(gdrive.clientId) }, [open, gdrive.clientId])

  const saveAndConnect = async () => {
    gdrive.setClientId(idInput)
    // connect() reads clientId from state — wait a tick for it to apply if it just changed
    if (idInput.trim() && idInput.trim() !== gdrive.clientId) {
      await new Promise((r) => setTimeout(r, 60))
    }
    await gdrive.connect()
  }

  const finishConnect = async () => {
    await gdrive.connect()
  }

  React.useEffect(() => { if (gdrive.connected && open) onOpenChange(false) }, [gdrive.connected, open, onOpenChange])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><KeyRound className="size-5 text-red-600" /> Connect Google Drive</DialogTitle>
          <DialogDescription>
            Read-only access to list and play your videos. Shareware never sees your password and stores nothing —
            Google’s official sign-in (GIS) runs in your browser; the short-lived token stays in this tab.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {setupNeeded && !gdrive.clientIdFromEnv && (
            <div className="space-y-3 rounded-lg border bg-muted/40 p-4 text-sm">
              <p className="font-medium">One-time setup (free, ~2 minutes)</p>
              <ol className="list-decimal space-y-1.5 pl-5 text-muted-foreground">
                <li>Open <span className="font-mono text-foreground">console.cloud.google.com</span> → create/select a project.</li>
                <li><strong className="text-foreground">APIs &amp; Services → Library</strong> → enable <strong className="text-foreground">Google Drive API</strong>.</li>
                <li><strong className="text-foreground">Credentials → Create Credentials → OAuth client ID</strong> → type <strong className="text-foreground">Web application</strong>.</li>
                <li>Under <strong className="text-foreground">Authorized JavaScript origins</strong> add this app’s origin (e.g. <span className="font-mono text-foreground">{window.location.origin}</span>).</li>
                <li>Copy the <strong className="text-foreground">Client ID</strong> and paste it below. (Or set <span className="font-mono text-foreground">PUBLIC_GOOGLE_CLIENT_ID</span> in a <span className="font-mono text-foreground">.env</span> file — see <span className="font-mono text-foreground">.env.example</span>.)</li>
              </ol>
            </div>
          )}

          {!gdrive.clientIdFromEnv && (
            <div className="space-y-2">
              <Label htmlFor="g-client-id">Google OAuth Client ID</Label>
              <Input
                id="g-client-id"
                placeholder="xxxx.apps.googleusercontent.com"
                value={idInput}
                onChange={(e) => setIdInput(e.target.value)}
                className="font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">Saved only in this browser (localStorage). No client secret is needed for browser sign-in.</p>
            </div>
          )}

          {gdrive.error && gdrive.error !== 'setup-required' && (
            <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">{gdrive.error}</p>
          )}

          <Button
            className="w-full bg-red-600 hover:bg-red-500"
            size="lg"
            disabled={gdrive.connecting || (!gdrive.clientIdFromEnv && !idInput.trim() && !gdrive.clientId)}
            onClick={() => void (setupNeeded && !gdrive.clientIdFromEnv ? saveAndConnect() : finishConnect())}
          >
            {gdrive.connecting ? <Loader2 className="animate-spin" /> : <Check />}
            {gdrive.connecting ? 'Connecting…' : 'Connect to Google Drive'}
          </Button>
          <p className="text-center text-xs text-muted-foreground">
            Requested scope: <span className="font-mono">drive.readonly</span> — list &amp; stream only, nothing can be modified or deleted.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// File browser: folders, search, paginated video list, pick one to play.
// ---------------------------------------------------------------------------
interface Crumb { id: string; name: string }
const ROOT: Crumb = { id: 'root', name: 'My Drive' }

export function GoogleDriveBrowser({
  open, onOpenChange, gdrive, onSelect, mode = 'watch',
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  gdrive: GoogleDriveState
  onSelect: (file: DriveFileItem) => void
  /** 'watch' = pick to play in a room; 'download' = pick to download the file */
  mode?: 'watch' | 'download'
}) {
  const isDownload = mode === 'download'
  const [crumbs, setCrumbs] = React.useState<Crumb[]>([ROOT])
  const [searchInput, setSearchInput] = React.useState('')
  const [search, setSearch] = React.useState('')
  const [files, setFiles] = React.useState<DriveFileItem[]>([])
  const [nextPageToken, setNextPageToken] = React.useState<string | undefined>(undefined)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const reqId = React.useRef(0)

  React.useEffect(() => {
    const t = window.setTimeout(() => setSearch(searchInput.trim()), 400)
    return () => window.clearTimeout(t)
  }, [searchInput])

  const folderId = crumbs[crumbs.length - 1]?.id ?? 'root'
  const token = gdrive.token?.value

  const load = React.useCallback(async (append: boolean, pageToken?: string) => {
    if (!token) return
    const myReq = ++reqId.current
    if (append) setLoadingMore(true); else setLoading(true)
    setError(null)
    try {
      const res = await listDriveFiles(token, {
        folderId, search: search || undefined, pageToken, pageSize: 50,
      })
      if (reqId.current !== myReq) return
      setFiles((prev) => (append ? [...prev, ...res.files] : res.files))
      setNextPageToken(res.nextPageToken)
    } catch (e) {
      if (reqId.current !== myReq) return
      if (e instanceof DriveApiError && e.status === 401) {
        setError('Your Google sign-in expired. Reconnect to keep browsing.')
      } else {
        setError(e instanceof Error ? e.message : 'Could not load files from Drive.')
      }
      if (!append) { setFiles([]); setNextPageToken(undefined) }
    } finally {
      if (reqId.current === myReq) { setLoading(false); setLoadingMore(false) }
    }
  }, [token, folderId, search])

  React.useEffect(() => {
    if (open && token) void load(false)
    if (!open) { setCrumbs([ROOT]); setSearchInput(''); setSearch('') }
  }, [open, token, folderId, search, load])

  const openFolder = (f: DriveFileItem) => {
    setCrumbs((c) => [...c, { id: f.id, name: f.name }])
    setSearchInput(''); setSearch('')
  }

  const videos = files.filter(isVideo)
  const folders = files.filter(isFolder)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92vh] flex-col p-0 sm:max-w-3xl">
        <div className="space-y-3 border-b px-5 pt-5 pb-3">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Film className="size-5 text-red-600" /> Your Google Drive</DialogTitle>
            <DialogDescription>{isDownload ? 'Pick a video to download it to this device.' : 'Pick a video to play in a watch room — friends join with the QR link in the theater.'}</DialogDescription>
          </DialogHeader>

          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search all your videos by name…"
              className="pl-9"
              aria-label="Search videos"
            />
          </div>

          {!search && (
            <nav className="flex flex-wrap items-center gap-1 text-sm" aria-label="Folder path">
              {crumbs.map((c, i) => (
                <span key={c.id} className="flex items-center gap-1">
                  {i > 0 && <ChevronRight className="size-3.5 text-muted-foreground" />}
                  <button
                    type="button"
                    className={cn('rounded px-1.5 py-0.5 font-medium hover:bg-muted', i === crumbs.length - 1 && 'text-muted-foreground')}
                    onClick={() => setCrumbs(crumbs.slice(0, i + 1))}
                  >{c.name}</button>
                </span>
              ))}
            </nav>
          )}
        </div>

        <ScrollArea className="min-h-0 flex-1 px-5">
          <div className="py-3">
            {!gdrive.connected ? (
              <div className="flex flex-col items-center gap-3 py-10 text-center">
                <CloudOff className="size-10 text-muted-foreground" />
                <p className="max-w-sm text-sm text-muted-foreground">Not connected to Google Drive yet.</p>
                <Button onClick={() => void gdrive.connect()}><KeyRound /> Connect Google Drive</Button>
              </div>
            ) : loading ? (
              <div className="flex items-center justify-center gap-2 py-14 text-muted-foreground"><Loader2 className="animate-spin" /> Loading your videos…</div>
            ) : error ? (
              <div className="space-y-3 py-10 text-center">
                <p className="mx-auto max-w-md text-sm text-destructive">{error}</p>
                <div className="flex justify-center gap-2">
                  <Button variant="outline" onClick={() => void load(false)}><RefreshCw /> Retry</Button>
                  {error.includes('expired') && <Button className="bg-red-600 hover:bg-red-500" onClick={() => void gdrive.connect()}>Reconnect</Button>}
                </div>
              </div>
            ) : files.length === 0 ? (
              <p className="py-14 text-center text-sm text-muted-foreground">
                {search ? `No videos matching “${search}”.` : 'No videos in this folder yet.'}
              </p>
            ) : (
              <div className="space-y-1">
                {folders.map((f) => (
                  <button
                    key={f.id} type="button" onClick={() => openFolder(f)}
                    className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition hover:bg-muted"
                  >
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-600"><Folder className="size-5" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">{f.name}</span>
                      <span className="block text-xs text-muted-foreground">Folder · {formatModified(f.modifiedTime)}</span>
                    </span>
                    <ChevronRight className="size-4 text-muted-foreground" />
                  </button>
                ))}
                {videos.map((f) => (
                  <div
                    key={f.id}
                    className="group flex items-center gap-3 rounded-lg px-3 py-2.5 transition hover:bg-muted"
                  >
                    <button type="button" onClick={() => onSelect(f)} className="flex min-w-0 flex-1 items-center gap-3 text-left" aria-label={`${isDownload ? 'Download' : 'Play'} ${f.name}`}>
                      <span className="relative h-12 w-[86px] shrink-0 overflow-hidden rounded-md bg-black">
                        <VideoThumbnail src={bigThumbnail(f, 320) ?? driveThumbnailUrl(f.id, 320)} className="absolute inset-0 h-full w-full" />
                        <span className="absolute inset-0 flex items-center justify-center bg-black/30 opacity-0 transition group-hover:opacity-100">
                          {isDownload ? <Download className="size-5 text-white" /> : <Play className="size-5 fill-white text-white" />}
                        </span>
                        {f.videoMediaMetadata?.durationMillis && (
                          <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[10px] font-medium text-white">{formatDurationMillis(f.videoMediaMetadata.durationMillis)}</span>
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{f.name}</span>
                        <span className="block text-xs text-muted-foreground">
                          {[f.mimeType.split('/')[1]?.toUpperCase(), formatBytes(f.size), formatModified(f.modifiedTime)].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                    </button>
                    {f.webViewLink && (
                      <a href={f.webViewLink} target="_blank" rel="noreferrer" title="Open in Google Drive"
                        className="shrink-0 rounded-md p-2 text-muted-foreground transition hover:bg-background hover:text-foreground">
                        <ExternalLink className="size-4" />
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            {nextPageToken && !loading && (
              <div className="flex justify-center py-4">
                <Button variant="outline" disabled={loadingMore} onClick={() => void load(true, nextPageToken)}>
                  {loadingMore ? <Loader2 className="animate-spin" /> : null} Load more
                </Button>
              </div>
            )}
          </div>
        </ScrollArea>

        <div className="flex items-center justify-between border-t px-5 py-3 text-xs text-muted-foreground">
          <span>{search ? `${videos.length} video${videos.length === 1 ? '' : 's'} found` : `${videos.length} video${videos.length === 1 ? '' : 's'} here`}</span>
          <Badge variant="secondary">drive.readonly</Badge>
        </div>
      </DialogContent>
    </Dialog>
  )
}
