import * as React from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { Check, Copy, Share2, Link2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { initials, colorForName } from '@/lib/drive'
import { cn } from '@/lib/utils'

interface Props {
  shareUrl: string
  room: string | null
}

/** Builds the shareable link; allows overriding the base URL (LAN IP / public host) so the QR works from phones. */
export function SharePanel({ shareUrl, room }: Props) {
  const [copied, setCopied] = React.useState(false)
  const [baseOverride, setBaseOverride] = React.useState(() => localStorage.getItem('shareware:baseUrl') ?? '')
  const [copiedBase, setCopiedBase] = React.useState(false)

  const effectiveUrl = React.useMemo(() => {
    const base = baseOverride.trim().replace(/\/$/, '')
    if (!base) return shareUrl
    try {
      const u = new URL(shareUrl)
      return `${base}${u.pathname}${u.search}`
    } catch { return shareUrl }
  }, [baseOverride, shareUrl])

  const copy = async (text: string, setFlag: (v: boolean) => void) => {
    try { await navigator.clipboard.writeText(text) }
    catch {
      const ta = document.createElement('textarea')
      ta.value = text; document.body.appendChild(ta); ta.select()
      document.execCommand('copy'); ta.remove()
    }
    setFlag(true); window.setTimeout(() => setFlag(false), 1800)
  }

  const isLocalhost = /localhost|127\.0\.0\.1/.test(new URL(effectiveUrl, window.location.origin).hostname)

  const nativeShare = async () => {
    try {
      await navigator.share({ title: 'Watch together on Shareware', url: effectiveUrl })
    } catch { /* user cancelled */ }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Share2 className="size-5" /> Invite friends</CardTitle>
        <CardDescription>
          {room ? <>Room <span className="font-mono font-semibold text-foreground">{room}</span> — anyone with this link or QR joins, already synced to the current moment.</> : 'Create a room to get a shareable link and QR code.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-col items-center gap-3 rounded-xl border bg-white p-4">
          <QRCodeSVG value={effectiveUrl} size={190} level="M" includeMargin={false} />
          <p className="text-center text-xs text-neutral-500">Scan with a phone camera to join on mobile</p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="share-link">Share link</Label>
          <div className="flex gap-2">
            <Input id="share-link" readOnly value={effectiveUrl} className="font-mono text-xs" onFocus={(e) => e.target.select()} />
            <Button type="button" onClick={() => void copy(effectiveUrl, setCopied)} className="shrink-0">
              {copied ? <Check /> : <Copy />} {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
          {'share' in navigator && (
            <Button type="button" variant="outline" className="w-full" onClick={() => void nativeShare()}>
              <Share2 /> Share via…
            </Button>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="base-url">Phone-friendly base URL <span className="font-normal text-muted-foreground">(optional)</span></Label>
          <Input
            id="base-url"
            placeholder={`e.g. http://${window.location.hostname}:3001`}
            value={baseOverride}
            onChange={(e) => { setBaseOverride(e.target.value); localStorage.setItem('shareware:baseUrl', e.target.value) }}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">
            {isLocalhost
              ? 'This link points at localhost — phones can’t reach it. On the same Wi-Fi, enter your computer’s LAN address (e.g. 192.168.1.20:3001) or a public URL, and the QR updates instantly.'
              : 'Looks reachable from other devices.'}
          </p>
          {baseOverride && (
            <Button type="button" variant="ghost" size="sm" className="h-auto p-0 text-xs underline" onClick={() => void copy(effectiveUrl, setCopiedBase)}>
              <Link2 className="size-3" /> {copiedBase ? 'Copied LAN link' : 'Copy LAN link instead'}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  )
}

export function MemberAvatars({ members, max = 5 }: { members: { name: string }[]; max?: number }) {
  const shown = members.slice(0, max)
  const extra = members.length - shown.length
  return (
    <div className="flex -space-x-2">
      {shown.map((m, i) => (
        <span key={i} title={m.name} className={cn('flex size-8 items-center justify-center rounded-full text-[11px] font-bold text-white ring-2 ring-background', colorForName(m.name))}>
          {initials(m.name)}
        </span>
      ))}
      {extra > 0 && <span className="flex size-8 items-center justify-center rounded-full bg-muted text-[11px] font-bold ring-2 ring-background">+{extra}</span>}
    </div>
  )
}
