import { forwardRef, useCallback } from 'react'
import { Link, useNavigate, type LinkProps, type NavigateOptions, type To } from 'react-router-dom'
import { useSpace } from '../contexts/SpaceContext'
import { safeAppPath } from '../lib/safeHttpUrl'
import { cn } from '../lib/utils'
import { useListSpace } from './browsingSpace'
import { isAllSpacesPath, isSpaceOnlyPath, pagePath, spaceOnlyHref } from './spacePath'

/**
 * Space-aware navigation. In the URL-scoped routing model every in-space destination lives at
 * `/spaces/:spaceId/…`. These wrappers let pages keep writing logical paths (`/proposals`,
 * `/tasks/${id}`) while the current Space is injected automatically. Top-level paths (`/home`,
 * `/settings`) and already-scoped paths pass through (see `spacePath`). Off-site or
 * protocol-relative strings are dropped — use `SafeExternalLink` for http(s) URLs.
 *
 * On a page over all Spaces a list keeps that scope (`pagePath`), and a page of one Space alone asks
 * which (`spaceOnlyHref`). An object's path falls back to the preferred Space, so such a page must
 * give an object it shows its own Space (`spaceId`), or write that Space into the path.
 */
function usePagePath(ownSpaceId?: string | null) {
  const { activeSpaceId, preferredSpaceId, spaces } = useSpace()
  const own = ownSpaceId ?? activeSpaceId
  const listSpace = useListSpace(activeSpaceId)
  return useCallback((to: string) => {
    if (!own && spaces?.length && isSpaceOnlyPath(to)) return spaceOnlyHref(spaces, to)
    return pagePath(ownSpaceId === undefined && isAllSpacesPath(to) ? listSpace : own, preferredSpaceId, to)
  }, [own, ownSpaceId, listSpace, preferredSpaceId, spaces])
}

export function useSpaceNavigate(ownSpaceId?: string | null) {
  const navigate = useNavigate()
  const resolve = usePagePath(ownSpaceId)
  return useCallback(
    ((to: To | number, options?: NavigateOptions) => {
      if (typeof to === 'number') return navigate(to)
      if (typeof to === 'string') {
        const safe = safeAppPath(to)
        if (!safe) return
        return navigate(resolve(safe), options)
      }
      return navigate(to, options)
    }) as ReturnType<typeof useNavigate>,
    [navigate, resolve],
  )
}

/** Drop-in replacement for react-router `Link` that resolves logical paths to the current Space. */
export const SpaceLink = forwardRef<HTMLAnchorElement, LinkProps & { spaceId?: string | null }>(function SpaceLink({ to, spaceId, ...rest }, ref) {
  const resolve = usePagePath(spaceId)
  if (typeof to === 'string') {
    const safe = safeAppPath(to)
    if (!safe) {
      return <span className={typeof rest.className === 'string' ? rest.className : undefined}>{rest.children}</span>
    }
    return <Link ref={ref} to={resolve(safe)} {...rest} />
  }
  return <Link ref={ref} to={to} {...rest} />
})

/**
 * A navigation target that may not resolve yet (`spaceHref` → `null`): inert and marked
 * unavailable until a Space is known, never a link that silently lands on Home.
 */
export const NavLinkOrInert = forwardRef<HTMLAnchorElement, Omit<LinkProps, 'to'> & { to: string | null }>(function NavLinkOrInert({ to, ...rest }, ref) {
  if (to !== null) return <Link ref={ref} to={to} {...rest} />
  return (
    <span aria-disabled="true" title={rest.title} aria-label={rest['aria-label']}
      className={cn(typeof rest.className === 'string' ? rest.className : undefined, 'pointer-events-none opacity-50')}>
      {rest.children}
    </span>
  )
})
