import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { stripSpacePrefix } from './navigation'
import { isInsideProject } from './projectHeaderSlot'

const OpenNotes = createContext<((change: 1 | -1) => void) | null>(null)

/**
 * What the page on screen asks of everything the Shell shows beside it, as
 * attributes above all of it: `data-inside-project` (a phone gives the bottom
 * bar to the work) and `data-note-open` (the floating controls step into the
 * note's status line). A page says so itself. CSS must not find it out with
 * `:has()` from up here: every keystroke below would then match the styles of
 * the whole page again.
 */
export function ShellFrame({ children }: { children: ReactNode }) {
  const insideProject = isInsideProject(stripSpacePrefix(useLocation().pathname))
  // Counted, since the page that opens can mount before the one it replaces is gone.
  const [notes, setNotes] = useState(0)
  const [change] = useState(() => (by: 1 | -1) => setNotes(open => open + by))
  return (
    <div className="contents" data-inside-project={insideProject ? '' : undefined} data-note-open={notes > 0 ? '' : undefined}>
      <OpenNotes.Provider value={change}>{children}</OpenNotes.Provider>
    </div>
  )
}

/** Says that this page has a note open, for as long as it is mounted and it does. Outside the Shell nothing needs to know. */
export function useNoteOpen(open: boolean): void {
  const change = useContext(OpenNotes)
  useLayoutEffect(() => {
    if (!open || !change) return
    change(1)
    return () => change(-1)
  }, [open, change])
}
