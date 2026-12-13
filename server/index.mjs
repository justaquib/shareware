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
import { createReadStream, existsSync, statSync } from 'node:fs'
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
  if (path === '/api/health') return json(res, 200, { ok: true, driveApiKey: Boolean(API_KEY), rooms: rooms.size })
  const streamMatch = path.match(/^\/api\/stream\/([-\w]+)$/)
  if (streamMatch && (req.method === 'GET' || req.method === 'HEAD')) return handleStream(req, res, streamMatch[1], url)
  const metaMatch = path.match(/^\/api\/meta\/([-\w]+)$/)
  if (metaMatch) return handleMeta(res, metaMatch[1])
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
