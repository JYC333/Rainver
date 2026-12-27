import { createContext, useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** A path inside one Project (`/projects/:id…`), as opposed to the Project list. */
export function isInsideProject(logicalPath: string): boolean {
  return /^\/projects\/[^/]+/.test(logicalPath)
}

/**
 * Where an open Project puts its name, back link and options: the Shell's own
 * header row. `null` when no Shell is mounted, and then the Project renders
 * the same row at the top of its page.
 */
const ProjectHeaderSlot = createContext<HTMLElement | null>(null)
export const ProjectHeaderSlotProvider = ProjectHeaderSlot.Provider

export function ProjectHeaderPortal({ children }: { children: ReactNode }) {
  const slot = useContext(ProjectHeaderSlot)
  if (slot) return createPortal(children, slot)
  return <div data-shell-chrome data-app-chrome className="flex h-14 min-w-0 shrink-0 items-center gap-2 border-b border-border bg-card px-3 max-md:gap-0.5 max-md:px-1">{children}</div>
}
