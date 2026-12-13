import * as React from 'react'
import { Film } from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Video thumbnail with a graceful fallback: when the remote thumbnail is
 * missing or fails to load, shows a placeholder tile instead of a broken image.
 */
export default function VideoThumbnail({
  src, className, iconClassName,
}: { src?: string | null; className?: string; iconClassName?: string }) {
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => { setFailed(false) }, [src])
  return (
    <span className={cn('relative block overflow-hidden bg-neutral-900', className)}>
      {src && !failed ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <span className="flex h-full w-full items-center justify-center bg-gradient-to-br from-neutral-800 to-neutral-950 text-neutral-500">
          <Film className={cn('h-2/5 w-2/5 max-h-10 max-w-10', iconClassName)} />
        </span>
      )}
    </span>
  )
}
