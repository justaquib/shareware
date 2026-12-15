# Shareware — watch Google Drive videos together, in sync

A shadcn/ui React app (Rsbuild + Tailwind v4) that streams a public Google Drive
video file and lets friends watch together: QR-code invites, live presence + chat,
and frame-synced play / pause / seek / speed — with a YouTube-style player.

## Quick start

```bash
npm install
npm run dev:full   # sync server (:3001) + web app (Rsbuild, usually :3000)
```

Open the web app, paste a Drive link (file must be shared **“Anyone with the
link”**), hit **Create watch room**, then scan the QR code / copy the invite link.

- **Production (single origin):** `npm run build && npm run start` — the Node
  server serves `dist/` and handles `/api` + `/ws` on port **3001**
  (`PORT=8080 npm start` to change).
- **Web only:** `npm run dev` — if the server isn’t running, playback falls
  back to Google’s own embed player (smooth, but no remote-control sync).
- **Better Drive upstream (recommended):** `DRIVE_API_KEY=... npm run server`
  uses the Drive API v3 `alt=media` endpoint, which handles Range requests
  cleanly for every file size. Without a key, the server uses Drive’s public
  `uc?export=download` endpoint and resolves the large-file interstitial.

### Deploy on Cloudflare (Workers frontend + sync Worker)

Cloudflare hosts the static frontend separately from the watch-party
WebSocket sync server, so deploy both pieces:

```bash
# 1) Sync worker (Durable Objects, one per room) — print its wss:// origin:
npx wrangler login
npm run worker:deploy        # -> https://shareware-sync.<account>.workers.dev

# 2) Frontend (Workers Static Assets, root wrangler.jsonc):
PUBLIC_SYNC_WS_URL=wss://shareware-sync.<account>.workers.dev npm run build
npx wrangler deploy          # -> https://shareware.<account>.workers.dev
```

(Cloudflare Pages works too: build `npm run build` with the same
`PUBLIC_SYNC_WS_URL` env var, output `dist/`.)
Current production deployment (account owning `suvhida.com`):
frontend https://shareware.suvhida.com (`routes` custom domain in
`wrangler.jsonc`), sync `wss://shareware-sync.suvhida.com`
(`routes` custom domain in `cloudflare/wrangler.toml`) — Worker custom
domains require the zone and Worker to be in the same Cloudflare account,
so deploy with the Wrangler login for that account (`npx wrangler whoami`
to confirm). Chat, presence and synced
controls (YouTube, direct files, HLS) work over the sync worker. The Drive
range-stream proxy and Download Video features live in the Node server, so
on Cloudflare-only hosting Drive playback falls back to Google’s embed
player (smooth playback, limited remote-control sync); run
`npm run server` behind the same domain if you need those too. For
downloads on static hosting, deploy that Node server at a public https
origin and point the app at it with build env `PUBLIC_DOWNLOAD_API_URL`,
the Download section’s **Download server URL** field, or localStorage
`shareware:downloadApiUrl` — YouTube/Instagram downloads need yt-dlp and
cannot run on Workers/Pages.
Local worker dev: `npm run worker:dev` (port 8787) — point the app at it
with `PUBLIC_SYNC_WS_URL=ws://127.0.0.1:8787`, the `localStorage` key
`shareware:syncWsUrl`, or the Room tab’s **Sync server URL** field.

## Connect your Google Drive (browse & pick)

On the home page, **Connect Google Drive** signs you in with Google’s official
GIS OAuth flow (read-only `drive.readonly` scope — list and stream only).
You then get a file browser (folders, search, thumbnails, durations, sizes)
plus a “recent videos” strip; picking a video creates a watch room for it.
Private files work for you: your short-lived (~1 h) token is sent only to this
app’s own stream proxy, never into share links — friends still need access to
that file in Drive (share it with them, or “Anyone with the link”).

One-time setup: Google’s browser sign-in needs a free **OAuth Client ID**
(no secret). The in-app dialog walks through creating one and saving it in
your browser, or set it once for everyone:

```bash
cp .env.example .env   # PUBLIC_GOOGLE_CLIENT_ID=xxxx.apps.googleusercontent.com
```

Enable the Drive API in your Google Cloud project and add your app’s origin
(e.g. `http://localhost:3000`) under *Authorized JavaScript origins*.

Other sources on the home page: paste a Drive share link, a **direct video
URL** hosted anywhere (`.mp4`, `.webm`, `.m3u8`…), or play a local file solo.

## Two sections

The home page has two sections (selector under the hero):

1. **Join Watch Party** (default, the original app) — connect Drive or paste a
   link, create a room, share the QR, and watch together in sync.
2. **Download Video** — save a video from any link to this device:
   - Google Drive share links (public, or private via your connected Drive token)
   - Direct media URLs (.mp4/.webm/.mov/…)
   - HLS `.m3u8` streams — merged server-side into a single `.ts` file
   - “Download from your Drive” — the same folder browser, in download mode

   Flow: paste link → server probes it (`/api/download…?info=1`) → ready card
   shows filename/size/duration → download with progress (or a native browser
   download for very large files). YouTube/Vimeo-style page links are rejected
   politely (they’re watch pages, not files). If the server is offline, the UI
   falls back to a direct browser download from the source.

Server download endpoints (streamed, attachment disposition):

```
GET /api/download/:fileId(?access_token=)(&info=1)
GET /api/download?url=<encoded>(&info=1)
```

## How smooth streaming works

| Mode | What it is |
|---|---|
| **Server stream** (default when server is up) | `GET /api/stream/:fileId` proxies Drive with byte-**Range** forwarding and chunked streaming (never buffers the whole file). The custom player shows the buffered bar, seeks instantly, and auto-hides controls like YouTube. |
| **Google player** | `drive.google.com/file/d/…/preview` iframe — Google’s own smooth player; fallback when no server / Drive blocks direct streaming. Not remote-controllable, so sync is limited. |
| **Direct file** | `<video src="drive…/uc?export=download">` — works for many public MP4s. |
| **HLS (.m3u8)** | Any `?src=…m3u8` plays via HLS.js with adaptive quality levels. “Try the sample HLS stream” on the home page uses a public test stream. |
| **Local file** | `<input type=file>` plays solo in your browser (friends can’t see it — use Drive to share). |

## Watch-party sync

- WebSocket rooms (`/ws?room=CODE`) with host election (first in = host),
  presence avatars, chat, emoji reactions, late-join catch-up, and reconnect
  with backoff.
- The host’s play/pause/seek/rate events are server-timestamped and relayed
  instantly; guests correct drift by seeking (far off) or brief playback-rate
  nudges (close), plus a 5 s host heartbeat. An “Anyone can control” toggle
  lives in the Room tab.
- Share links carry `?room=&file=&t=` so friends land at the same moment.
  The Share panel’s QR updates live — set **Phone-friendly base URL** to your
  LAN IP (`http://192.168.x.x:3001`) or a public URL so phones can reach it.

## Player shortcuts

`Space/K` play · `J/L` ∓10 s · `←/→` seek · `↑/↓` volume · `M` mute ·
`F` fullscreen · `I` picture-in-picture · `0–9` jump to % · double-click
sides to seek / center for fullscreen.

## Project layout

```
src/components/VideoPlayer.tsx   YouTube-style player (buffered seek bar, HLS, PiP, shortcuts)
src/components/SharePanel.tsx    QR code + copyable invite link + LAN base URL
src/components/GoogleDriveBrowser.tsx  Drive connect/setup dialog + folder/video browser
src/hooks/useGoogleDrive.ts      GIS OAuth token state (sessionStorage, auto-expiry)
src/lib/googleDrive.ts           GIS loader, Drive API v3 listing/search
src/components/ChatPanel.tsx     Room chat + reactions
src/components/DownloadVideo.tsx Download-from-any-link UI (probe, progress, Drive picker)
src/components/ui/               shadcn/ui components (Radix primitives)
src/hooks/useWatchParty.ts       WebSocket client: presence, chat, reconnect, latency
src/lib/syncServer.ts            Sync-server URL resolution (same-origin, PUBLIC_SYNC_WS_URL, or localStorage override)
src/lib/drive.ts                 Drive link parsing, stream/preview/direct URLs, room codes
server/index.mjs                 Range-stream proxy for Drive + WS rooms + static hosting
cloudflare/worker.mjs            Cloudflare Worker sync server (Durable Object per room, same protocol)
cloudflare/wrangler.toml         Sync worker deploy config (shareware-sync)
wrangler.jsonc                   Frontend deploy config (Workers Static Assets, SPA fallback)
```

## Notes

- Nothing is uploaded or stored: video bytes stream straight from Drive through
  the proxy; rooms/chat live in server memory only.
- Rooms auto-expire; the earliest member becomes host if the host leaves.
