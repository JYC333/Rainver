import { useState } from 'react'
import { FileText } from 'lucide-react'
import { cn } from '../../lib/utils'

/**
 * The first page of a PDF beside its title in a list, or an icon when there is no picture. The title says what it is, so
 * the picture is not read out.
 */
export function FileCover({ address, className }: { address: string | null; className?: string }) {
  const [broken, setBroken] = useState<string | null>(null)
  return <span aria-hidden="true" data-testid="file-cover"
    className={cn('flex aspect-[3/4] w-10 shrink-0 items-center justify-center overflow-hidden rounded-sm border border-border bg-muted text-muted-foreground', className)}>
    {address && broken !== address
      ? <img src={address} alt="" loading="lazy" decoding="async" className="size-full bg-white object-cover object-top" onError={() => setBroken(address)} />
      : <FileText className="size-4" />}
  </span>
}
