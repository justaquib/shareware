/**
 * Where the watch-party WebSocket sync server lives.
 *
 * Default: same origin (`ws(s)://<this host>/ws`) — used by the Node server
 * in server/index.mjs (local dev and single-origin prod).
 *
 * Split/static hosting (e.g. the web app on Cloudflare Pages): set the
 * build-time env PUBLIC_SYNC_WS_URL to the sync worker origin, e.g.
 *   PUBLIC_SYNC_WS_URL=wss://shareware-sync.<account>.workers.dev
 * (deploy first: `npx wrangler deploy -c cloudflare/wrangler.toml`).
 *
 * A runtime override (localStorage `shareware:syncWsUrl`) wins over the
 * build-time env — handy for pointing a deployed page at a different sync
 * server without rebuilding.
 */
export function configuredSyncBase(): string | null {
  try {
    const ls = window.localStorage.getItem('shareware:syncWsUrl')?.trim()
    if (ls) return ls
  } catch { /* storage unavailable */ }
  const env = import.meta.env.PUBLIC_SYNC_WS_URL?.trim()
  return env || null
}

export function syncWsUrl(room: string, name: string): string {
  const qs = `?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name || 'Guest')}`
  const base = configuredSyncBase()
  if (!base) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${window.location.host}/ws${qs}`
  }
  let b = base.replace(/\/+$/, '')
  b = b.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')
  if (!/^wss?:\/\//i.test(b)) b = `wss://${b}`
  return b.endsWith('/ws') ? `${b}${qs}` : `${b}/ws${qs}`
}
