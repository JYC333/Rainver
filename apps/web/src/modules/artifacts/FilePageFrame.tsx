import type { ReactNode } from 'react'
import { ArrowLeft } from 'lucide-react'
import { SpaceLink as Link } from '../../core/spaceNav'
import { Button } from '../../components/ui/button'
import { safeAppPath } from '../../lib/safeHttpUrl'

/** The page to go back to: under this Space's own Project page, in either of its addresses, and nowhere else. */
export function projectReturn(raw: string | null, spaceId: string | null, projectId: string | undefined): string | null {
  const path = spaceId && projectId ? safeAppPath(raw) : null
  if (!path) return null
  const space = `/spaces/${encodeURIComponent(spaceId!)}`, { pathname } = new URL(path, window.location.origin)
  return [`${space}/projects/`, `${space}/applications/projects/`]
    .some(root => `${pathname}/`.startsWith(`${root}${encodeURIComponent(projectId!)}/`)) ? path : null
}

/** A page that is one file: where it came from, its name, and the viewer in the rest of the window. */
export function FilePageFrame({ title, back, actions, notes, children }: {
  title: string; back: { to: string; label: string }; actions?: ReactNode; notes?: ReactNode; children: ReactNode
}) {
  return <div className="flex h-full min-h-0 flex-col">
    <div data-reader-frame className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2">
      <Button variant="ghost" size="sm" className="max-md:min-h-[44px]" asChild>
        <Link to={back.to}><ArrowLeft className="size-4 mr-1" />{back.label}</Link>
      </Button>
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>{title}</h1>
      {actions}
    </div>
    <div data-reader-frame className="contents">{notes}</div>
    <div className="min-h-0 flex-1">{children}</div>
  </div>
}
