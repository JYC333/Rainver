import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, type ReactNode } from 'react'
import { useMatch } from 'react-router-dom'
import { ApiRequestError, authApi, setSpaceContext } from '../api/client'
import { useAuth } from './AuthContext'
import type { SpaceWithMembership } from '../types/api'

/**
 * Space context — the user's set of real Spaces plus which one is currently active.
 *
 * The active Space is derived from the URL: space-scoped routes live at `/spaces/:spaceId/…`,
 * so `activeSpaceId` is read from the route params, not from local state. This makes Space a
 * first-class, deep-linkable, per-tab dimension. There is no imperative "set active space" —
 * to switch Space you navigate to its URL (see SpaceSwitcher / useSpaceNavigate). A URL naming a
 * Space the person is not in stays as it is and the Shell says so: it never becomes another Space.
 *
 * Home is a user-level surface that lives outside any Space; on it `activeSpaceId` is null and
 * must never filter the cross-space aggregates. `preferredSpaceId` is the Space to target when
 * building a space link from a user-scoped surface (active → last visited → default → personal).
 * It is a convenience for links alone: it never decides what an all-Spaces page shows or where it
 * writes. Such a page reads `/me/*` and names a row's own Space in every request.
 */
const EMPTY_SPACES: SpaceWithMembership[] = []

type MembershipError = 'failed' | 'denied' | null

interface SpaceContextValue {
  spaces: SpaceWithMembership[]
  spacesLoading: boolean
  spacesError: MembershipError
  userId: string
  personalSpaceId: string | null

  /** The active Space for the current route, read from the URL. Null on user-scoped routes. */
  activeSpaceId: string | null
  activeSpaceName: string | null

  /** Best Space to target when navigating into a Space from a user-scoped surface. */
  preferredSpaceId: string | null

  reloadSpaces: () => Promise<void>
}

const SpaceContext = createContext<SpaceContextValue | null>(null)

/**
 * One Space's own content inside a page over all Spaces: everything below reads,
 * writes and links as on that Space's page. Reads still name their Space
 * explicitly; this only says which one it is.
 */
export function SpaceScope({ spaceId, children }: { spaceId: string; children: ReactNode }) {
  const outer = useSpace()
  const value = useMemo(() => ({ ...outer, activeSpaceId: spaceId, activeSpaceName: outer.spaces.find(space => space.id === spaceId)?.name ?? null }), [outer, spaceId])
  return <SpaceContext.Provider value={value}>{children}</SpaceContext.Provider>
}

export function SpaceProvider({ children }: { children: ReactNode }) {
  const { currentUser } = useAuth()

  // Active Space comes straight from the URL — `/spaces/:spaceId/...`.
  const spaceMatch = useMatch('/spaces/:spaceId/*')
  const activeSpaceId = spaceMatch?.params.spaceId ?? null

  const [lastSpaceId, setLastSpaceId] = useState<string | null>(null)
  const [membership, setMembership] = useState<{ userId: string; spaces: SpaceWithMembership[]; error: MembershipError } | null>(null)
  const [ready, setReady] = useState(false)
  const userId = currentUser?.id ?? ''
  const spaces = membership?.userId === userId ? membership.spaces : EMPTY_SPACES
  const membershipRequest = useRef(0)
  const currentUserId = useRef(userId)
  currentUserId.current = userId

  // The person's own personal Space: the personal Space they own. Being a
  // member of someone else's never makes it theirs.
  const personalSpaceId = useMemo(
    () => spaces.find(s => s.type === 'personal' && s.role === 'owner')?.id ?? null,
    [spaces],
  )
  const activeSpaceName = useMemo(
    () => spaces.find(s => s.id === activeSpaceId)?.name ?? null,
    [spaces, activeSpaceId],
  )

  const has = useCallback(
    (id: string | null | undefined) => Boolean(id && spaces.some(s => s.id === id)),
    [spaces],
  )

  // The Space to target when entering a Space from a user-scoped surface.
  const preferredSpaceId = useMemo(() => {
    if (activeSpaceId && has(activeSpaceId)) return activeSpaceId
    if (has(lastSpaceId)) return lastSpaceId
    if (has(currentUser?.default_space_id)) return currentUser?.default_space_id ?? null
    return personalSpaceId ?? spaces[0]?.id ?? null
  }, [activeSpaceId, lastSpaceId, currentUser?.default_space_id, personalSpaceId, spaces, has])

  // Keep the API client's space header in sync BEFORE child effects run. Setting it during
  // render (parents render before children) guarantees space-scoped pages issue requests against
  // the correct Space on the first render after navigation, not a stale one.
  const apiSpace = activeSpaceId ?? preferredSpaceId
  const lastApiSync = useRef<string>('')
  if (apiSpace && apiSpace !== lastApiSync.current) {
    setSpaceContext(apiSpace)
    lastApiSync.current = apiSpace
  }

  useEffect(() => {
    setReady(true)
  }, [currentUser?.id])

  const reloadSpaces = useCallback(async () => {
    const request = ++membershipRequest.current
    if (!userId) { setMembership(null); return }
    let list: SpaceWithMembership[]
    let error: MembershipError = null
    try {
      list = await authApi.mySpaces()
    } catch (cause) {
      // Withhold cached memberships in either case. Only a refusal proves loss of access.
      error = cause instanceof ApiRequestError && [401, 403, 404, 409].includes(cause.status) ? 'denied' : 'failed'
      list = []
    }
    if (request === membershipRequest.current && userId === currentUserId.current) {
      setMembership({ userId, spaces: list, error })
    }
  }, [userId])

  useEffect(() => { reloadSpaces() }, [reloadSpaces])

  // Remember the last real Space visited (used to resolve preferredSpaceId off space routes).
  useEffect(() => {
    if (activeSpaceId && has(activeSpaceId) && activeSpaceId !== lastSpaceId) setLastSpaceId(activeSpaceId)
  }, [activeSpaceId, lastSpaceId, has])

  if (!ready) return null

  const value: SpaceContextValue = {
    spaces,
    spacesLoading: membership?.userId !== userId,
    spacesError: membership?.userId === userId ? membership.error : null,
    userId,
    personalSpaceId,
    activeSpaceId,
    activeSpaceName,
    preferredSpaceId,
    reloadSpaces,
  }

  return <SpaceContext.Provider value={value}>{children}</SpaceContext.Provider>
}

export function useSpace(): SpaceContextValue {
  const ctx = useContext(SpaceContext)
  if (!ctx) throw new Error('useSpace must be used inside SpaceProvider')
  return ctx
}
