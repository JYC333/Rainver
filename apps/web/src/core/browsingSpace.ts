import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'
import { stripSpacePrefix } from './navigation'
import { isObjectPage, shellShowsAllSpaces, shellSpaceFilter } from './navigationScope'

/** For list links only. Outside Shell, use the page's own Space. */
export const BrowsingSpace = createContext<string | null | undefined>(undefined)

export function useListSpace(fallback: string | null) {
  const scope = useContext(BrowsingSpace)
  return scope === undefined ? fallback : scope
}

interface Visit {
  user: string
  space: string | null
}

/**
 * Lists declare their scope in the URL. Objects declare their owner there
 * instead. Carry the previous list choice through an object's tabs, keeping
 * it on that history entry for reload and Back without modifying shared URLs
 * or issuing an extra router navigation. A fresh deep link has no origin.
 */
export function useBrowsingSpace(user: string, activeSpaceId: string | null) {
  const { pathname, search, state, key } = useLocation()
  const action = useNavigationType()
  const last = useRef<Visit | null>(null)
  const logical = stripSpacePrefix(pathname)
  const noteChoice = logical.startsWith('/knowledge/notes/') && typeof state?.notesAllSpaces === 'boolean'
  const inherit = activeSpaceId !== null && isObjectPage(logical) && !noteChoice
  const filter = shellSpaceFilter(pathname, search)
  const direct = filter ?? (shellShowsAllSpaces(pathname, search, state) ? null : activeSpaceId)
  const entry: (Visit & { key: string }) | undefined = window.history.state?.rainverBrowse
  const source = action === 'POP' ? (entry?.key === key ? entry : null) : last.current
  const space = inherit && source?.user === user && (source.space === null || typeof source.space === 'string')
    ? source.space : direct

  useLayoutEffect(() => {
    last.current = { user, space }
    const current = window.history.state
    // An effect in the destination may already have navigated elsewhere.
    if (!inherit || space === direct || current?.key !== key || current.rainverBrowse?.key === key) return
    try {
      window.history.replaceState({ ...current, rainverBrowse: { key, user, space } }, '')
    } catch {
      // Browsers may throttle history writes. In-page navigation still works.
    }
  }, [key, user, space, direct, inherit])

  return space
}
