import * as React from 'react'
import { Send, Smile } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { colorForName, initials } from '@/lib/drive'
import { cn } from '@/lib/utils'
import type { ChatMessage, Member } from '@/lib/types'

const EMOJIS = ['❤️', '😂', '🔥', '👏', '😮', '🎬', '🍿', '😎']

interface Props {
  chat: ChatMessage[]
  members: Member[]
  myName: string
  onSend: (text: string) => void
  onReaction: (emoji: string) => void
  connected: boolean
}

export function ChatPanel({ chat, members, myName, onSend, onReaction, connected }: Props) {
  const [draft, setDraft] = React.useState('')
  const bottomRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [chat.length])

  const submit = () => {
    if (!draft.trim()) return
    onSend(draft); setDraft('')
  }

  return (
    <div className="flex h-full min-h-[320px] flex-col">
      <ScrollArea className="min-h-0 flex-1 px-4">
        <div className="space-y-3 py-3">
          {!connected && (
            <p className="rounded-md bg-muted px-3 py-2 text-center text-xs text-muted-foreground">
              Chat needs the sync server (<code>npm run server</code>). You can still watch solo below.
            </p>
          )}
          {chat.length === 0 && connected && (
            <p className="py-6 text-center text-sm text-muted-foreground">Say hi 👋 — messages sync live for everyone in the room.</p>
          )}
          {chat.map((m) => {
            const mine = m.name === myName && !m.system
            return (
              <div key={m.id} className={cn('flex gap-2', mine && 'flex-row-reverse')}>
                <span className={cn('flex size-7 shrink-0 items-center justify-center rounded-full text-[10px] font-bold text-white', m.system ? 'bg-muted text-muted-foreground' : colorForName(m.name))}>
                  {m.system ? '•' : initials(m.name)}
                </span>
                <div className={cn('max-w-[78%]', mine && 'text-right')}>
                  <div className="text-xs font-medium text-muted-foreground">{m.name} · {new Date(m.ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
                  <div className={cn('mt-0.5 inline-block rounded-2xl px-3 py-1.5 text-sm break-words', m.system ? 'text-muted-foreground italic' : mine ? 'bg-primary text-primary-foreground' : 'bg-muted')}>
                    {m.text}
                  </div>
                </div>
              </div>
            )
          })}
          <div ref={bottomRef} />
        </div>
      </ScrollArea>

      <div className="border-t px-3 py-2">
        <div className="mb-2 flex items-center gap-1">
          <Smile className="size-4 text-muted-foreground" />
          {EMOJIS.map((e) => (
            <button key={e} type="button" onClick={() => onReaction(e)} className="rounded-md px-1 text-base transition hover:scale-125" aria-label={`React ${e}`}>{e}</button>
          ))}
          <span className="ml-auto text-xs text-muted-foreground">{members.length} watching</span>
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => { e.preventDefault(); submit() }}
        >
          <Input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={connected ? 'Message the room…' : 'Server offline — chat unavailable'} disabled={!connected} maxLength={500} />
          <Button type="submit" size="icon" disabled={!connected || !draft.trim()} aria-label="Send message"><Send /></Button>
        </form>
      </div>
    </div>
  )
}
