import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

export type ProjectQuickAction = 'task' | 'note'

/** Navigation state, not a URL: only a click here asks for it, never an opened or shared link. */
export const quickActionState = (action: ProjectQuickAction) => ({ projectQuickAction: action })

/** Whether the page was opened to do `action`. Read once; the entry forgets it, so Back or a reload does not repeat it. */
export function useProjectQuickAction(action: ProjectQuickAction): boolean {
  const location = useLocation()
  const navigate = useNavigate()
  const asked = (location.state as { projectQuickAction?: string } | null)?.projectQuickAction === action
  const [taken, setTaken] = useState(asked)
  useEffect(() => {
    if (!asked) return
    setTaken(true)
    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null })
  }, [asked, location.pathname, location.search, location.hash, navigate])
  return taken || asked
}
