/**
 * Where the watch-party WebSocket sync server lives.
 *
 * Resolution order:
 *  1. Runtime override (localStorage `shareware:syncWsUrl`) — wins when set,
 *     EXCEPT when it points at this page's own host (a common paste mistake:
 *     pasting the app URL instead of the sync worker URL). A same-host
 *     override is ignored so the build-time env below can still apply.
 *  2. Build-time env PUBLIC_SYNC_WS_URL (e.g.
 *     wss://shareware-sync.<account>.workers.dev or wss://shareware-sync.suvhida.com).
 *  3. Derived candidate: `shareware-sync.<registrable domain>` for
 *     subdomain app hosts (shareware.example.com -> shareware-sync.example.com),
 *     then same-origin — tried in order until one connects (see
 *     syncWsCandidates / useWatchParty). Same-origin alone is the default for
 *     local dev and single-origin prod (Node server in server/index.mjs).
 */
export function configuredSyncBase(): string | null {
  try {
    const ls = window.localStorage.getItem('shareware:syncWsUrl')?.trim()
    if (ls) {
      try {
        const host = new URL(ls.includes('://') ? ls : `https://${ls}`).host
        if (host !== window.location.host) return ls
        // Same-host "override" is the app URL pasted by mistake — ignore it.
      } catch {
        return ls
      }
    }
  } catch { /* storage unavailable */ }
  const env = import.meta.env.PUBLIC_SYNC_WS_URL?.trim()
  return env || null
}

function joinWs(base: string, qs: string): string {
  let b = base.replace(/\/+$/, '')
  b = b.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://')
  if (!/^wss?:\/\//i.test(b)) b = `wss://${b}`
  return b.endsWith('/ws') ? `${b}${qs}` : `${b}/ws${qs}`
}

/** Ordered WS URLs to try: explicit config only, else derived sync subdomain then same-origin. */
export function syncWsCandidates(room: string, name: string): string[] {
  const qs = `?room=${encodeURIComponent(room)}&name=${encodeURIComponent(name || 'Guest')}`
  const base = configuredSyncBase()
  if (base) return [joinWs(base, qs)]
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  const host = window.location.host
  const out: string[] = []
  const labels = host.split('.')
  const isIp = /^[\d.]+(:\d+)?$/.test(host) || host.startsWith('[')
  if (!isIp && labels.length >= 3 && labels[0] !== 'shareware-sync') {
    out.push(`${proto}//shareware-sync.${labels.slice(1).join('.')}/ws${qs}`)
  }
  out.push(`${proto}//${host}/ws${qs}`)
  return [...new Set(out)]
}

export function syncWsUrl(room: string, name: string): string {
  return syncWsCandidates(room, name)[0]
}
