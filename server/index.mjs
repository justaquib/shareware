// Shareware server: Google Drive range-stream proxy + watch-party WebSocket sync.
// Zero frameworks — Node http + ws only.
//
//   npm run server            # http://localhost:3001 (serves dist/ in production)
//   DRIVE_API_KEY=... npm run server   # cleaner Drive upstream via Drive API v3
//
// Endpoints:
//   GET /api/health
//   GET /api/stream/:fileId   Range-streaming proxy for a public Drive video file
//   GET /api/meta/:fileId     File metadata (requires DRIVE_API_KEY)
//   WS  /ws?room=CODE&name=NAME   Watch-party rooms (play/pause/seek sync, chat, reactions)

import http from 'node:http'
import { spawn } from 'node:child_process'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'

const PORT = Number(process.env.PORT || 3001)
const API_KEY = process.env.DRIVE_API_KEY || ''
const rootDir = resolve(fileURLToPath(new URL('../', import.meta.url)))
const distDir = join(rootDir, 'dist')
const FILE_ID_RE = /^[-\w]{10,64}$/

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
}

function json(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}
function sanitizeName(name) {
  const n = String(name || 'Guest').trim().slice(0, 32)
  return n || 'Guest'
}

// ---------------------------------------------------------------------------
// Drive upstream
// ---------------------------------------------------------------------------
async function driveDownloadResponse(fileId, rangeHeader, accessToken) {
  const headers = {}
  if (rangeHeader) headers.range = rangeHeader
  if (accessToken) {
    // Owner's browser token (from GIS sign-in): lets this user stream their
    // private Drive files through the smooth range proxy. Short-lived (~1h),
    // used only for this upstream call, never logged or cached.
    return fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
      headers: { ...headers, authorization: `Bearer ${accessToken}` },
      redirect: 'follow',
    })
  }
  if (API_KEY) {
    return fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&key=${API_KEY}`, { headers, redirect: 'follow' })
  }
  // Public-file path: the uc?export=download endpoint with confirm=t works for
  // most files; large files return a virus-scan interstitial HTML form which we
  // parse and resubmit (Google's download form -> drive.usercontent.google.com).
  let resp = await fetch(`https://drive.google.com/uc?export=download&id=${fileId}&confirm=t`, { headers, redirect: 'follow' })
  const ctype = resp.headers.get('content-type') || ''
  if (resp.ok && ctype.includes('text/html')) {
    const html = await resp.text()
    const formMatch = html.match(/<form[^>]*action="([^"]+)"/i)
    const action = formMatch?.[1]?.replace(/&amp;/g, '&')
    const fields = [...html.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)]
      .map((m) => [m[1], m[2].replace(/&amp;/g, '&')])
    if (action && fields.length) {
      const url = new URL(action)
      for (const [k, v] of fields) if (!url.searchParams.has(k)) url.searchParams.set(k, v)
      resp = await fetch(url.toString(), { headers, redirect: 'follow' })
    }
  }
  return resp
}

async function handleStream(req, res, fileId, url) {
  if (!FILE_ID_RE.test(fileId)) return json(res, 400, { error: 'Invalid Drive file id' })
  const rawToken = url.searchParams.get('access_token') || ''
  const accessToken = /^[-\w.]{20,2048}$/.test(rawToken) ? rawToken : ''
  try {
    const upstream = await driveDownloadResponse(fileId, req.headers.range, accessToken)
    if (!upstream.ok && upstream.status !== 206) {
      const hint = accessToken && upstream.status === 401
        ? 'Google rejected your sign-in token (it may have expired) — reconnect Google Drive and try again.'
        : 'Make sure the file is shared as "Anyone with the link", or connect the Drive account that owns it.'
      return json(res, upstream.status === 404 ? 404 : 502, {
        error: `Drive upstream returned ${upstream.status}. ${hint}`,
      })
    }
    const out = {
      'content-type': upstream.headers.get('content-type') || 'video/mp4',
      'accept-ranges': 'bytes',
      'access-control-allow-origin': '*',
      'access-control-expose-headers': 'content-length, content-range, accept-ranges',
      'cache-control': accessToken ? 'private, no-store' : 'public, max-age=3600',
    }
    for (const h of ['content-length', 'content-range']) {
      const v = upstream.headers.get(h)
      if (v) out[h] = v
    }
    res.writeHead(upstream.status, out)
    if (req.method === 'HEAD' || !upstream.body) return res.end()
    // Stream chunk-by-chunk (never buffer the whole file) -> instant start + smooth seeking.
    for await (const chunk of upstream.body) res.write(chunk)
    res.end()
  } catch (err) {
    if (!res.headersSent) json(res, 502, { error: `Stream proxy failed: ${err.message}` })
    else res.destroy(err)
  }
}

async function handleMeta(res, fileId) {
  if (!FILE_ID_RE.test(fileId)) return json(res, 400, { error: 'Invalid Drive file id' })
  if (!API_KEY) return json(res, 501, { error: 'Set DRIVE_API_KEY on the server to enable metadata.' })
  try {
    const r = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,mimeType,size,thumbnailLink,videoMediaMetadata&key=${API_KEY}`,
    )
    const body = await r.json().catch(() => null)
    if (!r.ok) return json(res, r.status, { error: body?.error?.message || 'Drive API error' })
    json(res, 200, body)
  } catch (err) {
    json(res, 502, { error: err.message })
  }
}

// ---------------------------------------------------------------------------
// Download Video: Drive files, direct media URLs, and HLS streams.
//   GET /api/download/:fileId(?access_token=)         -> attachment stream
//   GET /api/download/:fileId?info=1                  -> JSON metadata
//   GET /api/download?url=<encoded>[&info=1]          -> same for any http(s) URL
// HLS playlists are downloaded segment-by-segment and concatenated into a
// single .ts file (playable in VLC/QuickTime/mpv) streamed to the browser.
// ---------------------------------------------------------------------------
function sanitizeFilename(name, fallback = 'video') {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
  return clean || fallback
}
function filenameFromDisposition(h) {
  if (!h) return null
  const star = h.match(/filename\*=UTF-8''([^;]+)/i)
  if (star) { try { return decodeURIComponent(star[1]) } catch { /* fall through */ } }
  const plain = h.match(/filename="?([^";]+)"?/i)
  return plain?.[1] ?? null
}
function extFromMime(mime) {
  const map = { 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/x-m4v': '.m4v', 'video/mp2t': '.ts', 'application/octet-stream': '.mp4' }
  return map[mime] || ''
}
function attachmentDisposition(filename) {
  const safe = sanitizeFilename(filename)
  return `attachment; filename="${safe.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}
function parseTotalSize(headers) {
  const cr = headers.get('content-range')
  const m = cr?.match(/\/(\d+)\s*$/)
  if (m) return Number(m[1])
  const cl = headers.get('content-length')
  return cl ? Number(cl) : undefined
}
function guardDownloadUrl(raw) {
  let u
  try { u = new URL(raw) } catch { return { error: 'Invalid URL' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Only http(s) links are supported' }
  const host = u.hostname.toLowerCase()
  // Block cloud metadata endpoints; private LAN hosts are allowed (user's own media server).
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === '100.100.100.200') {
    return { error: 'That host is not allowed' }
  }
  return { url: u }
}
function parseHlsPlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((s) => s.trim())
  let bestVariant = null
  let bestBandwidth = -1
  let durationSec = 0
  const segments = []
  let mapUri = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const bw = Number(line.match(/BANDWIDTH=(\d+)/)?.[1] || 0)
      const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'))
      if (uri && bw > bestBandwidth) { bestBandwidth = bw; bestVariant = uri }
    } else if (line.startsWith('#EXTINF:')) {
      durationSec += Number(line.slice(8).split(',')[0]) || 0
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uri = line.match(/URI="([^"]+)"/)?.[1]
      if (uri) mapUri = uri
    } else if (line && !line.startsWith('#')) {
      segments.push(line)
    }
  }
  if (bestVariant) return { master: true, variantUrl: new URL(bestVariant, baseUrl).toString() }
  const resolved = segments.map((s) => new URL(s, baseUrl).toString())
  if (mapUri) resolved.unshift(new URL(mapUri, baseUrl).toString())
  return { master: false, segments: resolved, durationSec }
}
async function resolveHls(rawUrl) {
  // Fetch playlist(s), following master -> media playlist (max 3 hops).
  let current = rawUrl
  for (let hop = 0; hop < 3; hop++) {
    const resp = await fetch(current, { redirect: 'follow' })
    if (!resp.ok) throw new Error(`Playlist returned ${resp.status}`)
    const text = await resp.text()
    if (!text.startsWith('#EXTM3U')) throw new Error('That URL is not an HLS playlist')
    const parsed = parseHlsPlaylist(text, resp.url || current)
    if (!parsed.master) return { mediaUrl: resp.url || current, segments: parsed.segments, durationSec: parsed.durationSec }
    current = parsed.variantUrl
  }
  throw new Error('Could not resolve HLS playlist (too many nested masters)')
}
function baseNameFromUrl(rawUrl, fallbackExt = '') {
  try {
    const u = new URL(rawUrl)
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '')
    if (last && last.includes('.')) return sanitizeFilename(last)
    return sanitizeFilename(last || 'video') + fallbackExt
  } catch { return 'video' + fallbackExt }
}
async function pipeBody(body, res) {
  for await (const chunk of body) res.write(chunk)
  res.end()
}

async function handleDownloadDrive(req, res, fileId, url) {
  if (!FILE_ID_RE.test(fileId)) return json(res, 400, { error: 'Invalid Drive file id' })
  const rawToken = url.searchParams.get('access_token') || ''
  const accessToken = /^[-\w.]{20,2048}$/.test(rawToken) ? rawToken : ''
  const infoOnly = url.searchParams.get('info') === '1'
  try {
    const upstream = await driveDownloadResponse(fileId, infoOnly ? 'bytes=0-0' : req.headers.range, accessToken)
    if (!upstream.ok && upstream.status !== 206) {
      const hint = accessToken && upstream.status === 401
        ? 'Google rejected your sign-in token (it may have expired) — reconnect Google Drive and try again.'
        : 'Make sure the file is shared as "Anyone with the link", or connect the Drive account that owns it.'
      return json(res, upstream.status === 404 ? 404 : 502, { error: `Drive upstream returned ${upstream.status}. ${hint}` })
    }
    const contentType = upstream.headers.get('content-type') || 'video/mp4'
    let filename = filenameFromDisposition(upstream.headers.get('content-disposition'))
    if (!filename && API_KEY && !accessToken) {
      try {
        const meta = await (await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=name&key=${API_KEY}`)).json()
        if (meta?.name) filename = meta.name
      } catch { /* fallback below */ }
    }
    if (!filename) filename = `drive-${fileId}${extFromMime(contentType) || '.mp4'}`
    filename = sanitizeFilename(filename, `drive-${fileId}.mp4`)
    if (infoOnly) {
      if (upstream.body) { try { await upstream.body.cancel() } catch { /* noop */ } }
      return json(res, 200, { type: 'file', filename, size: parseTotalSize(upstream.headers), contentType })
    }
    res.writeHead(200, {
      'content-type': contentType,
      'content-disposition': attachmentDisposition(filename),
      ...(upstream.headers.get('content-length') && upstream.status === 200 ? { 'content-length': upstream.headers.get('content-length') } : {}),
      'access-control-allow-origin': '*',
      'cache-control': accessToken ? 'private, no-store' : 'private, no-cache',
    })
    if (!upstream.body) return res.end()
    await pipeBody(upstream.body, res)
  } catch (err) {
    if (!res.headersSent) json(res, 502, { error: `Download failed: ${err.message}` })
    else res.destroy(err)
  }
}

async function handleDownloadUrl(req, res, url) {
  const guarded = guardDownloadUrl(url.searchParams.get('url') || '')
  if (guarded.error) return json(res, 400, { error: guarded.error })
  const target = guarded.url.toString()
  const infoOnly = url.searchParams.get('info') === '1'
  const isHlsByName = /\.m3u8($|\?)/i.test(target)
  try {
    if (isHlsByName) {
      const hls = await resolveHls(target)
      const filename = baseNameFromUrl(target).replace(/\.m3u8$/i, '') + '.ts'
      if (infoOnly) return json(res, 200, { type: 'hls', filename: sanitizeFilename(filename), segments: hls.segments.length, durationSec: Math.round(hls.durationSec) })
      res.writeHead(200, {
        'content-type': 'video/mp2t',
        'content-disposition': attachmentDisposition(filename),
        'access-control-allow-origin': '*',
        'cache-control': 'private, no-cache',
      })
      for (const segUrl of hls.segments) {
        const seg = await fetch(segUrl, { redirect: 'follow' })
        if (!seg.ok || !seg.body) continue
        for await (const chunk of seg.body) res.write(chunk)
      }
      return res.end()
    }

    if (infoOnly) {
      const upstream = await fetch(target, { redirect: 'follow', headers: { range: 'bytes=0-2047' } })
      if (!upstream.ok && upstream.status !== 206) return json(res, upstream.status === 404 ? 404 : 502, { error: `That link returned HTTP ${upstream.status}` })
      const contentType = upstream.headers.get('content-type') || 'application/octet-stream'
      // Peek at the first bytes: an HLS playlist served without .m3u8 extension
      let headText = ''
      if (upstream.body) {
        const reader = upstream.body.getReader()
        const first = await reader.read()
        if (first.value) headText = new TextDecoder().decode(first.value.slice(0, 64))
        try { await reader.cancel() } catch { /* noop */ }
      }
      if (headText.startsWith('#EXTM3U') || contentType.includes('mpegurl')) {
        const hls = await resolveHls(target)
        const filename = baseNameFromUrl(target).replace(/\.m3u8$/i, '') + '.ts'
        return json(res, 200, { type: 'hls', filename: sanitizeFilename(filename), segments: hls.segments.length, durationSec: Math.round(hls.durationSec) })
      }
      if (contentType.includes('text/html')) {
        return json(res, 422, { error: 'That link returned a web page, not a video file. Paste the direct media file URL (.mp4/.webm/.m3u8) or a Drive share link.' })
      }
      let filename = filenameFromDisposition(upstream.headers.get('content-disposition'))
      if (!filename) filename = baseNameFromUrl(target, extFromMime(contentType))
      return json(res, 200, { type: 'file', filename: sanitizeFilename(filename), size: parseTotalSize(upstream.headers), contentType })
    }

    const upstream = await fetch(target, { redirect: 'follow', headers: req.headers.range ? { range: req.headers.range } : {} })
    if (!upstream.ok && upstream.status !== 206) return json(res, upstream.status === 404 ? 404 : 502, { error: `That link returned HTTP ${upstream.status}` })
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream'
    if (contentType.includes('mpegurl') || /\.m3u8($|\?)/i.test(upstream.url || target)) {
      // Redirect landed on a playlist despite the original name — treat as HLS.
      const hls = await resolveHls(upstream.url || target)
      const filename = baseNameFromUrl(target).replace(/\.m3u8$/i, '') + '.ts'
      res.writeHead(200, { 'content-type': 'video/mp2t', 'content-disposition': attachmentDisposition(filename), 'access-control-allow-origin': '*', 'cache-control': 'private, no-cache' })
      for (const segUrl of hls.segments) {
        const seg = await fetch(segUrl, { redirect: 'follow' })
        if (!seg.ok || !seg.body) continue
        for await (const chunk of seg.body) res.write(chunk)
      }
      return res.end()
    }
    let filename = filenameFromDisposition(upstream.headers.get('content-disposition')) || baseNameFromUrl(target, extFromMime(contentType))
    res.writeHead(upstream.status === 206 ? 200 : upstream.status, {
      'content-type': contentType,
      'content-disposition': attachmentDisposition(sanitizeFilename(filename)),
      ...(upstream.headers.get('content-length') && upstream.status === 200 ? { 'content-length': upstream.headers.get('content-length') } : {}),
      'access-control-allow-origin': '*',
      'cache-control': 'private, no-cache',
    })
    if (!upstream.body) return res.end()
    await pipeBody(upstream.body, res)
  } catch (err) {
    if (!res.headersSent) json(res, 502, { error: `Download failed: ${err.message}` })
    else res.destroy(err)
  }
}

// ---------------------------------------------------------------------------
// Download Video: whole-site downloads via yt-dlp (YouTube, Vimeo, …).
//   GET /api/download/site?url=<encoded>&info=1            -> JSON info + format options
//   GET /api/download/site?url=<encoded>&format=720|1080|audio|mp3&title=<title>
// yt-dlp merges/downloads into a temp file (real MP4 via ffmpeg), then we
// stream it to the browser and delete it. Requires `yt-dlp` (and ffmpeg for
// merging) on the server PATH; override binary with YTDLP_PATH.
// Only download content you own or have permission to download.
// ---------------------------------------------------------------------------
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp'
const YTDLP_COOKIES_FILE = process.env.YTDLP_COOKIES_FILE || ''
// YouTube bot-checks datacenter IPs: extraction needs a JS runtime to solve
// challenges (deno, installed in the Docker image) and often a signed-in
// cookies file (YTDLP_COOKIES_FILE, e.g. a Render secret file) to pass bot
// checks. The cookies file is optional — passing --cookies only when the
// file exists keeps local/residential use unchanged.
function ytdlpCommonArgs() {
  const args = ['--no-warnings', '--no-playlist']
  if (YTDLP_COOKIES_FILE && existsSync(YTDLP_COOKIES_FILE)) args.push('--cookies', YTDLP_COOKIES_FILE)
  return args
}
// YouTube aggressively bot-checks datacenter IPs ("Failed to extract any
// player response"). The default client is tried first; on failure we retry
// with alternate player clients that are often allowed from cloud IPs.
// Non-YouTube sites get a single attempt (these args are youtube-only).
function isYouTubeTarget(target) {
  try { const h = new URL(target).hostname; return h.includes('youtube') || h === 'youtu.be' } catch { return false }
}
function ytClientAttempts(target) {
  if (!isYouTubeTarget(target)) return [[]]
  return [
    [],
    ['--extractor-args', 'youtube:player_client=visionos,web_safari,tv'],
    ['--extractor-args', 'youtube:player_client=ios,mweb,android_tv'],
  ]
}
const SITE_FORMAT_SELECTORS = {
  '720': 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/best[height<=720]/best',
  '1080': 'bv*[height<=1080][ext=mp4]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/best[height<=1080]/best',
  audio: 'ba[ext=m4a]/ba/best',
  mp3: 'ba[ext=m4a]/ba/best',
}
let activeSiteDownloads = 0
const MAX_CONCURRENT_SITE_DOWNLOADS = 2

function ytdlpMissingError() {
  return 'yt-dlp is not installed on the server. Install it with `brew install yt-dlp` (macOS) or `pip install yt-dlp`, make sure ffmpeg is available, then restart the server.'
}
function lastYtdlpError(stderrText) {
  const lines = String(stderrText || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const errLines = lines.filter((l) => /^(ERROR|WARNING:.*\[extractor\]|Unable|error)/i.test(l))
  const pick = errLines[errLines.length - 1] || lines[lines.length - 1] || 'yt-dlp failed'
  return pick.replace(/^ERROR:\s*/i, '').slice(0, 300)
}
function runYtdlpJsonOnce(target, extraArgs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(YTDLP_BIN, ['-j', ...ytdlpCommonArgs(), ...(extraArgs || []), '--', target], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let done = false
    const fail = (e) => { if (!done) { done = true; clearTimeout(timer); e.stderrText = err; reject(e) } }
    const timer = setTimeout(() => { if (!done) { done = true; proc.kill('SIGTERM'); const e = new Error('yt-dlp timed out while reading the page. Try again.'); e.stderrText = err; reject(e) } }, 90_000)
    proc.stdout.on('data', (c) => { out += c; if (out.length > 25_000_000) { proc.kill('SIGTERM') } })
    proc.stderr.on('data', (c) => { err += c })
    proc.on('error', (e) => fail(e.code === 'ENOENT' ? new Error('YTDLP_MISSING') : e))
    proc.on('close', (code) => {
      if (done) return
      if (code !== 0) return fail(new Error(lastYtdlpError(err)))
      try { done = true; clearTimeout(timer); resolve(JSON.parse(out)) } catch { fail(new Error('Could not parse video info from that page.')) }
    })
  })
}
// Tries each player-client attempt until one returns downloadable formats
// (a client can "succeed" yet return only storyboards — keep falling back).
async function runYtdlpJson(target) {
  const attempts = ytClientAttempts(target)
  let lastError = null
  let lastInfo = null
  for (let i = 0; i < attempts.length; i++) {
    try {
      const info = await runYtdlpJsonOnce(target, attempts[i])
      if (siteFormatOptions(info.formats).length) return info
      lastInfo = info
    } catch (e) {
      if (e.message === 'YTDLP_MISSING') throw e
      lastError = e
      console.error(`[shareware] yt-dlp info attempt ${i + 1}/${attempts.length} failed for ${target}: ${e.message}`)
      if (e.stderrText) console.error(String(e.stderrText).slice(-2000))
    }
  }
  if (lastInfo) return lastInfo
  throw lastError || new Error('yt-dlp failed')
}
function sitePlatformLabel(hostname, extractor) {
  const h = (hostname || '').replace(/^www\./, '')
  if (h.includes('youtube') || h === 'youtu.be') return 'YouTube'
  if (h.includes('vimeo')) return 'Vimeo'
  if (h.includes('dailymotion')) return 'Dailymotion'
  if (h.includes('twitch')) return 'Twitch'
  return extractor || h
}
function siteFormatOptions(formats) {
  const list = (formats || []).filter((f) => f && f.url)
  const vids = list.filter((f) => f.vcodec && f.vcodec !== 'none')
  const audOnly = list.filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
  const sizeOf = (f) => Number(f?.filesize || f?.filesize_approx || 0) || undefined
  const bestVid = (maxH) => {
    const pool = vids.filter((f) => (f.height || 0) <= maxH)
    const mp4 = pool.filter((f) => f.ext === 'mp4')
    const src = mp4.length ? mp4 : pool
    return src.sort((a, b) => ((b.height || 0) - (a.height || 0)) || ((sizeOf(b) || 0) - (sizeOf(a) || 0)))[0]
  }
  const bestAud = audOnly.find((f) => f.ext === 'm4a') || audOnly[0]
  const options = []
  for (const [id, label] of [['1080', 'MP4 · up to 1080p'], ['720', 'MP4 · up to 720p']]) {
    const v = bestVid(Number(id))
    if (!v) continue
    const size = (sizeOf(v) || 0) + (v.acodec && v.acodec !== 'none' ? 0 : (sizeOf(bestAud) || 0))
    options.push({ id, label, ext: 'mp4', size: size || undefined })
  }
  if (bestAud || list.length) {
    options.push({ id: 'audio', label: 'Audio · M4A', ext: 'm4a', size: sizeOf(bestAud) })
    options.push({ id: 'mp3', label: 'MP3 audio', ext: 'mp3', size: sizeOf(bestAud) })
  }
  return options
}

const FFMPEG_BIN = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE_BIN = process.env.FFPROBE_PATH || 'ffprobe'

// Many sites (Instagram, YouTube AV1, …) only offer VP9/AV1/HEVC video, which
// Safari/QuickTime/many players cannot decode inside an MP4 — the file then
// plays audio only. Probe the downloaded file and, unless it is already
// H.264, transcode it to a universally playable H.264 + AAC MP4.
function probeVideoCodec(file) {
  return new Promise((resolve) => {
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    let proc
    try {
      proc = spawn(FFPROBE_BIN, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name', '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { return finish(null) }
    let out = ''
    proc.stdout.on('data', (c) => { out += c })
    proc.on('error', () => finish(null))
    proc.on('close', () => {
      try { finish(JSON.parse(out)?.streams?.[0]?.codec_name || null) } catch { finish(null) }
    })
  })
}

function transcodeVideoToH264(src, dest, registerProc) {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-i', src, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', dest]
    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    if (registerProc) registerProc(proc)
    let errText = ''
    proc.stderr.on('data', (c) => { errText += c; if (errText.length > 200_000) errText = errText.slice(-100_000) })
    proc.on('error', reject)
    proc.on('close', (code) => (code === 0 ? resolve(dest) : reject(new Error(`ffmpeg transcode failed (exit ${code})`))))
  })
}

async function handleDownloadSite(req, res, url) {
  const guarded = guardDownloadUrl(url.searchParams.get('url') || '')
  if (guarded.error) return json(res, 400, { error: guarded.error })
  const target = guarded.url.toString()
  const infoOnly = url.searchParams.get('info') === '1'

  if (infoOnly) {
    let info
    try {
      info = await runYtdlpJson(target)
    } catch (e) {
      if (e.message === 'YTDLP_MISSING') return json(res, 501, { error: ytdlpMissingError(), code: 'YTDLP_MISSING' })
      return json(res, 422, { error: `Could not read that page: ${e.message}` })
    }
    const options = siteFormatOptions(info.formats)
    if (!options.length) return json(res, 422, { error: 'No downloadable video/audio formats were found on that page.' })
    const title = sanitizeFilename(info.title || 'video')
    return json(res, 200, {
      type: 'site',
      platform: sitePlatformLabel(guarded.url.hostname, info.extractor),
      title,
      filename: `${title}.mp4`,
      thumbnail: info.thumbnail || undefined,
      durationSec: info.duration ? Math.round(info.duration) : undefined,
      options,
    })
  }

  // ---- Download: yt-dlp into a temp file, then stream it to the browser ----
  if (activeSiteDownloads >= MAX_CONCURRENT_SITE_DOWNLOADS) {
    return json(res, 429, { error: 'The server is busy downloading another video — try again in a moment.' })
  }
  const formatId = SITE_FORMAT_SELECTORS[url.searchParams.get('format') || '720'] ? (url.searchParams.get('format') || '720') : '720'
  const isAudio = formatId === 'audio' || formatId === 'mp3'
  const audioFormat = formatId === 'mp3' ? 'mp3' : 'm4a'
  const title = sanitizeFilename(url.searchParams.get('title') || 'video')
  activeSiteDownloads++
  let released = false
  const release = () => { if (!released) { released = true; activeSiteDownloads = Math.max(0, activeSiteDownloads - 1) } }
  let tmpDir = null
  let proc = null
  let clientGone = false
  const cleanup = async () => {
    if (proc && !proc.killed) { try { proc.kill('SIGTERM') } catch { /* noop */ } }
    if (tmpDir) { try { await rm(tmpDir, { recursive: true, force: true }) } catch { /* noop */ } tmpDir = null }
  }
  res.on('close', () => {
    clientGone = true
    release()
    void cleanup()
  })
  try {
    tmpDir = await mkdtemp(join(tmpdir(), 'shareware-dl-'))
    const outTemplate = join(tmpDir, 'media.%(ext)s')
    let errText = ''
    let produced = []
    const attempts = ytClientAttempts(target)
    for (let i = 0; i < attempts.length; i++) {
      if (clientGone) return
      for (const f of await readdir(tmpDir)) { try { await rm(join(tmpDir, f), { force: true }) } catch { /* noop */ } }
      const args = ['--no-progress', ...ytdlpCommonArgs(), ...attempts[i], '-f', SITE_FORMAT_SELECTORS[formatId], '-o', outTemplate]
      if (isAudio) args.push('-x', '--audio-format', audioFormat)
      else args.push('--merge-output-format', 'mp4')
      args.push('--', target)
      proc = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      errText = ''
      proc.stderr.on('data', (c) => { errText += c; if (errText.length > 200_000) errText = errText.slice(-100_000) })
      const exitCode = await new Promise((resolve, reject) => {
        proc.on('error', (e) => reject(e))
        proc.on('close', (code) => resolve(code))
      })
      if (clientGone) return
      produced = (await readdir(tmpDir)).filter((f) => f.startsWith('media.') && !f.endsWith('.part'))
      if (exitCode === 0 && produced.length) break
      console.error(`[shareware] yt-dlp download attempt ${i + 1}/${attempts.length} failed for ${target}: ${lastYtdlpError(errText)}`)
      if (errText) console.error(String(errText).slice(-2000))
    }
    if (clientGone) return
    if (!produced.length) {
      await cleanup()
      release()
      return json(res, 502, { error: `yt-dlp couldn't download that: ${lastYtdlpError(errText)}` })
    }
    // Prefer the final merged/extracted extension; ignore partial (.part) files.
    let finalName = produced.find((f) => !f.endsWith('.part')) || produced[0]
    let filePath = join(tmpDir, finalName)
    // Playability fix: transcode non-H.264 video (VP9/AV1/HEVC) to H.264+AAC
    // MP4 so the video track plays everywhere, not just the audio.
    if (!isAudio && !clientGone) {
      const vcodec = await probeVideoCodec(filePath)
      if (vcodec && vcodec !== 'h264') {
        const converted = join(tmpDir, 'media-h264.mp4')
        try {
          await transcodeVideoToH264(filePath, converted, (p) => { proc = p })
          filePath = converted
          finalName = 'media-h264.mp4'
        } catch { /* fall back to the original file */ }
      }
    }
    if (clientGone) return
    const st = await stat(filePath)
    const ext = extname(finalName).toLowerCase() || (isAudio ? `.${audioFormat}` : '.mp4')
    const filename = `${title}${ext.startsWith('.') ? ext : `.${ext}`}`
    res.writeHead(200, {
      'content-type': formatId === 'mp3' ? 'audio/mpeg' : isAudio ? 'audio/mp4' : 'video/mp4',
      'content-disposition': attachmentDisposition(filename),
      'content-length': st.size,
      'access-control-allow-origin': '*',
      'cache-control': 'private, no-cache',
    })
    const stream = createReadStream(filePath)
    stream.on('error', () => res.destroy())
    stream.pipe(res)
    res.on('finish', () => {
      release()
      void cleanup()
    })
  } catch (e) {
    await cleanup()
    release()
    if (res.headersSent) return res.destroy(e)
    if (e.code === 'ENOENT') return json(res, 501, { error: ytdlpMissingError(), code: 'YTDLP_MISSING' })
    return json(res, 502, { error: `Download failed: ${e.message}` })
  }
}

// ---------------------------------------------------------------------------
// Static dist (production single-origin hosting)
// ---------------------------------------------------------------------------
function serveStatic(req, res, pathname) {
  if (!existsSync(distDir)) return false
  let path = pathname === '/' ? '/index.html' : pathname
  let file = join(distDir, path)
  if (!file.startsWith(distDir) || !existsSync(file) || statSync(file).isDirectory()) {
    file = join(distDir, 'index.html') // SPA fallback
  }
  if (!existsSync(file)) return false
  const ext = extname(file)
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable' })
  createReadStream(file).pipe(res)
  return true
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  const path = url.pathname

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'range, content-type', 'access-control-allow-methods': 'GET, HEAD, OPTIONS' })
    return res.end()
  }
  if (path === '/api/health') return json(res, 200, { ok: true, driveApiKey: Boolean(API_KEY), rooms: rooms.size, downloads: true })
  const streamMatch = path.match(/^\/api\/stream\/([-\w]+)$/)
  if (streamMatch && (req.method === 'GET' || req.method === 'HEAD')) return handleStream(req, res, streamMatch[1], url)
  const metaMatch = path.match(/^\/api\/meta\/([-\w]+)$/)
  if (metaMatch) return handleMeta(res, metaMatch[1])
  if (path === '/api/download/site' && req.method === 'GET') return handleDownloadSite(req, res, url)
  const dlDriveMatch = path.match(/^\/api\/download\/([-\w]+)$/)
  if (dlDriveMatch && req.method === 'GET') return handleDownloadDrive(req, res, dlDriveMatch[1], url)
  if (path === '/api/download' && req.method === 'GET') return handleDownloadUrl(req, res, url)
  if (path.startsWith('/api/')) return json(res, 404, { error: 'Not found' })

  if (serveStatic(req, res, path)) return
  json(res, 200, { ok: true, service: 'shareware-server', hint: 'Run `npm run build` for the web app, or `npm run dev` (Rsbuild proxies /api and /ws here).' })
})

// ---------------------------------------------------------------------------
// Watch-party rooms over WebSocket
// ---------------------------------------------------------------------------
const rooms = new Map() // code -> { members: Map<id, member>, hostId, controlMode, lastControl, chat: [] }
const PALETTE = ['bg-red-500', 'bg-orange-500', 'bg-amber-500', 'bg-green-600', 'bg-teal-600', 'bg-sky-600', 'bg-violet-600', 'bg-pink-600', 'bg-rose-500', 'bg-indigo-600']
function colorFor(name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length]
}
function getRoom(code) {
  let room = rooms.get(code)
  if (!room) {
    room = { members: new Map(), hostId: null, controlMode: 'host', lastControl: null, chat: [], createdAt: Date.now() }
    rooms.set(code, room)
  }
  return room
}
function memberList(room) {
  return [...room.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, isHost: m.id === room.hostId }))
}
function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)) }
function broadcast(room, obj, exceptId) {
  for (const m of room.members.values()) if (m.id !== exceptId) send(m.ws, obj)
}
function broadcastPresence(room) {
  broadcast(room, { type: 'presence', members: memberList(room), hostId: room.hostId, controlMode: room.controlMode })
}
function systemChat(room, text) {
  const message = { id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: 'Room', text, ts: Date.now(), system: true }
  room.chat.push(message)
  if (room.chat.length > 50) room.chat.shift()
  broadcast(room, { type: 'chat', message })
}

const wss = new WebSocketServer({ noServer: true })
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (url.pathname !== '/ws') { socket.destroy(); return }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, url))
})

wss.on('connection', (ws, _req, url) => {
  const roomCode = (url.searchParams.get('room') || 'LOBBY').toUpperCase().slice(0, 16)
  const name = sanitizeName(url.searchParams.get('name'))
  const room = getRoom(roomCode)
  const id = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
  const member = { id, name, color: colorFor(name), ws, joinedAt: Date.now() }
  room.members.set(id, member)
  if (!room.hostId) room.hostId = id
  const isHost = room.hostId === id

  send(ws, { type: 'welcome', id, room: roomCode, isHost, hostId: room.hostId, members: memberList(room), controlMode: room.controlMode })
  if (room.lastControl) send(ws, { type: 'state', event: room.lastControl })
  for (const message of room.chat.slice(-20)) send(ws, { type: 'chat', message })
  broadcastPresence(room)
  systemChat(room, `${name} joined the room`)

  ws.on('message', (data) => {
    let msg
    try { msg = JSON.parse(String(data)) } catch { return }
    switch (msg.type) {
      case 'ping':
        send(ws, { type: 'pong', t: msg.t, serverTime: Date.now() })
        break
      case 'sync-control': {
        const ev = msg.event || {}
        const allowed = room.controlMode === 'anyone' || room.hostId === id || room.members.size <= 1
        if (!allowed) return
        const stamped = {
          type: ev.type || 'sync',
          time: Number(ev.time) || 0,
          playing: Boolean(ev.playing),
          rate: Number(ev.rate) || 1,
          at: Date.now(), // single shared clock: clients compensate drift against this + latency
          from: id, fromName: name,
        }
        room.lastControl = stamped
        broadcast(room, { type: 'sync', event: stamped }, id)
        break
      }
      case 'chat': {
        const text = String(msg.text || '').trim().slice(0, 500)
        if (!text) return
        const message = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, text, ts: Date.now() }
        room.chat.push(message)
        if (room.chat.length > 50) room.chat.shift()
        broadcast(room, { type: 'chat', message }, id)
        break
      }
      case 'reaction': {
        const emoji = String(msg.emoji || '').slice(0, 8)
        if (!emoji) return
        broadcast(room, { type: 'reaction', reaction: { emoji, name, id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } }, id)
        break
      }
      case 'set-control': {
        if (room.hostId !== id) return
        if (msg.mode !== 'host' && msg.mode !== 'anyone') return
        room.controlMode = msg.mode
        broadcastPresence(room)
        systemChat(room, msg.mode === 'anyone' ? 'Anyone can now control playback' : 'Only the host controls playback')
        break
      }
    }
  })

  const cleanup = () => {
    if (!room.members.has(id)) return
    room.members.delete(id)
    if (room.hostId === id) {
      const next = room.members.values().next().value
      room.hostId = next ? next.id : null
      if (next) broadcast(room, { type: 'host', hostId: next.id })
    }
    broadcastPresence(room)
    systemChat(room, `${name} left the room`)
    if (room.members.size === 0) rooms.delete(roomCode)
  }
  ws.on('close', cleanup)
  ws.on('error', cleanup)
})

// Reap abandoned rooms periodically
setInterval(() => {
  const now = Date.now()
  for (const [code, room] of rooms) if (room.members.size === 0 && now - room.createdAt > 10 * 60_000) rooms.delete(code)
}, 60_000).unref()

server.listen(PORT, () => {
  console.log(`shareware server listening on http://localhost:${PORT}`)
  console.log(`  stream proxy:  GET /api/stream/<driveFileId>  ${API_KEY ? '(Drive API key)' : '(public-link mode)'}`)
  console.log(`  watch party:   ws://localhost:${PORT}/ws?room=CODE`)
  if (existsSync(distDir)) console.log(`  serving web app from ${distDir}`)
  else console.log(`  (no dist/ yet — run "npm run build", or use "npm run dev" which proxies here)`)
})
