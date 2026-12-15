// Shareware sync server as a Cloudflare Worker + Durable Objects.
// Mirrors server/index.mjs room semantics exactly (same wire protocol), so
// the web app can run fully on Cloudflare: static frontend on Pages +
// this worker for watch-party sync (presence, chat, host-controlled playback).
//
// Deploy:  npx wrangler deploy -c cloudflare/wrangler.toml
// Then set PUBLIC_SYNC_WS_URL=wss://shareware-sync.<you>.workers.dev
// on the Pages build and redeploy the frontend.
//
// Routes:
//   GET /api/health                  -> { ok: true, sync: 'cloudflare-worker' }
//   GET /ws?room=CODE&name=NAME      -> WebSocket (Durable Object per room)

const PALETTE = ['bg-red-500', 'bg-orange-500', 'bg-amber-500', 'bg-green-600', 'bg-teal-600', 'bg-sky-600', 'bg-violet-600', 'bg-pink-600', 'bg-rose-500', 'bg-indigo-600']

function colorFor(name) {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length]
}

function sanitizeName(name) {
  const n = String(name || 'Guest').trim().slice(0, 32)
  return n || 'Guest'
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    },
  })
}

export class SharewareRoom {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.members = new Map() // id -> { id, name, color, ws, joinedAt }
    this.hostId = null
    this.controlMode = 'host'
    this.lastControl = null
    this.chat = []
    this.loaded = false
  }

  // Persist only durable room state (control mode, last sync position, chat).
  // Live members/host are connection-scoped, matching the Node server.
  async ensureLoaded() {
    if (this.loaded) return
    this.loaded = true
    try {
      const saved = await this.ctx.storage.get('state')
      if (saved) {
        if (saved.controlMode === 'anyone' || saved.controlMode === 'host') this.controlMode = saved.controlMode
        if (saved.lastControl) this.lastControl = saved.lastControl
        if (Array.isArray(saved.chat)) this.chat = saved.chat.slice(-50)
      }
    } catch { /* fresh room */ }
  }

  async persist() {
    try {
      await this.ctx.storage.put('state', { controlMode: this.controlMode, lastControl: this.lastControl, chat: this.chat.slice(-50) })
    } catch { /* storage unavailable in some local modes */ }
  }

  memberList() {
    return [...this.members.values()].map((m) => ({ id: m.id, name: m.name, color: m.color, isHost: m.id === this.hostId }))
  }

  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)) } catch { /* socket closing */ }
  }

  broadcast(obj, exceptId) {
    for (const m of this.members.values()) if (m.id !== exceptId) this.send(m.ws, obj)
  }

  broadcastPresence() {
    this.broadcast({ type: 'presence', members: this.memberList(), hostId: this.hostId, controlMode: this.controlMode })
  }

  async systemChat(text) {
    const message = { id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: 'Room', text, ts: Date.now(), system: true }
    this.chat.push(message)
    if (this.chat.length > 50) this.chat.shift()
    this.broadcast({ type: 'chat', message })
    await this.persist()
  }

  cleanup(member) {
    if (!this.members.has(member.id)) return
    this.members.delete(member.id)
    if (this.hostId === member.id) {
      const next = this.members.values().next().value
      this.hostId = next ? next.id : null
      if (next) this.broadcast({ type: 'host', hostId: next.id })
    }
    this.broadcastPresence()
    void this.systemChat(`${member.name} left the room`)
  }

  async fetch(request) {
    await this.ensureLoaded()
    const url = new URL(request.url)
    const roomCode = ((this.ctx.id && this.ctx.id.name) || url.searchParams.get('room') || 'LOBBY').toUpperCase().slice(0, 16)
    const name = sanitizeName(url.searchParams.get('name'))
    const upgrade = request.headers.get('Upgrade') || ''
    if (upgrade.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 })
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]
    server.accept()

    const id = `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`
    const member = { id, name, color: colorFor(name), ws: server, joinedAt: Date.now() }
    this.members.set(id, member)
    if (!this.hostId) this.hostId = id
    const isHost = this.hostId === id

    this.send(server, { type: 'welcome', id, room: roomCode, isHost, hostId: this.hostId, members: this.memberList(), controlMode: this.controlMode })
    if (this.lastControl) this.send(server, { type: 'state', event: this.lastControl })
    for (const message of this.chat.slice(-20)) this.send(server, { type: 'chat', message })
    this.broadcastPresence()
    void this.systemChat(`${name} joined the room`)

    server.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      switch (msg.type) {
        case 'ping':
          this.send(server, { type: 'pong', t: msg.t, serverTime: Date.now() })
          break
        case 'sync-control': {
          const ev = msg.event || {}
          const allowed = this.controlMode === 'anyone' || this.hostId === id || this.members.size <= 1
          if (!allowed) return
          const stamped = {
            type: ev.type || 'sync',
            time: Number(ev.time) || 0,
            playing: Boolean(ev.playing),
            rate: Number(ev.rate) || 1,
            at: Date.now(),
            from: id,
            fromName: name,
          }
          this.lastControl = stamped
          this.broadcast({ type: 'sync', event: stamped }, id)
          void this.persist()
          break
        }
        case 'chat': {
          const text = String(msg.text || '').trim().slice(0, 500)
          if (!text) return
          const message = { id: `m-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name, text, ts: Date.now() }
          this.chat.push(message)
          if (this.chat.length > 50) this.chat.shift()
          this.broadcast({ type: 'chat', message }, id)
          void this.persist()
          break
        }
        case 'reaction': {
          const emoji = String(msg.emoji || '').slice(0, 8)
          if (!emoji) return
          this.broadcast({ type: 'reaction', reaction: { emoji, name, id: `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` } }, id)
          break
        }
        case 'set-control': {
          if (this.hostId !== id) return
          if (msg.mode !== 'host' && msg.mode !== 'anyone') return
          this.controlMode = msg.mode
          this.broadcastPresence()
          void this.systemChat(msg.mode === 'anyone' ? 'Anyone can now control playback' : 'Only the host controls playback')
          break
        }
      }
    })
    server.addEventListener('close', () => this.cleanup(member))
    server.addEventListener('error', () => this.cleanup(member))

    return new Response(null, { status: 101, webSocket: client })
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const path = url.pathname

    if (path === '/api/health') {
      return jsonResponse({ ok: true, sync: 'cloudflare-worker', driveApiKey: false, downloads: false })
    }
    if (path === '/ws') {
      const roomCode = (url.searchParams.get('room') || 'LOBBY').toUpperCase().slice(0, 16)
      const id = env.ROOMS.idFromName(roomCode)
      const stub = env.ROOMS.get(id)
      return stub.fetch(request)
    }
    if (path === '/') {
      return jsonResponse({ ok: true, service: 'shareware-sync-worker', hint: 'WebSocket sync at /ws?room=CODE&name=NAME — set PUBLIC_SYNC_WS_URL to this origin in the web app build.' })
    }
    return jsonResponse({ error: 'Not found' }, 404)
  },
}
