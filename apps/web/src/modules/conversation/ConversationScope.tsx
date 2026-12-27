import { createContext, forwardRef, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react'
import type { LinkProps } from 'react-router-dom'
import { SpaceLink } from '../../core/spaceNav'
import { spacePath } from '../../core/navigation'
import { useLifetime } from '../../lib/useLifetime'
import { ShownRuns, ShownRunsContext } from '../runs/shownRuns'
import { scopeIdentity, type PanelScope } from './scopeIdentity'

const Scope = createContext<PanelScope>({})

/**
 * Source Space, request lifetime and Runs of one mounted conversation/Run panel. The lifetime is that of the access
 * the panel has (`scopeIdentity`): when the person or their role changes, its signal aborts and another begins, and
 * the Runs read so far are let go. The panel itself stays mounted, with what is being written and where it is read.
 *
 * `onPage` marks a control placed on a panel rather than a panel of its own: it has the access of the one around it
 * and shows that one's Runs. Only the Space its requests name may differ, and a Run belongs to one Space. A panel within
 * another has Runs of its own, and with the same access is told which ones may be asked for again (`ShownRuns.restore`).
 */
export function ConversationScope({ spaceId, actionUserId, actionRole, onPage = false, children }: { spaceId?: string; actionUserId?: string; actionRole?: string; onPage?: boolean; children: ReactNode }) {
  const inherited = useContext(Scope)
  const around = useContext(ShownRunsContext)
  return <RequestLifetime key={spaceId ?? inherited.spaceId ?? 'active'} spaceId={spaceId ?? inherited.spaceId} actionUserId={actionUserId ?? inherited.actionUserId}
    actionRole={actionRole ?? inherited.actionRole} around={around} onPage={onPage}>{children}</RequestLifetime>
}

function RequestLifetime({ spaceId, actionUserId, actionRole, around, onPage, children }: { spaceId?: string; actionUserId?: string; actionRole?: string; around: ShownRuns | null; onPage: boolean; children: ReactNode }) {
  const page = onPage ? around : null
  const identity = scopeIdentity({ spaceId, actionUserId, actionRole })
  const [{ controller, runs }, renew] = useLifetime(identity, () => ({ controller: new AbortController(), runs: new ShownRuns() }))
  const outside = scopeIdentity(useContext(Scope))
  const within = !page && identity === outside ? around : null
  useLayoutEffect(() => within?.contain(runs), [within, runs])
  // With the commit that ends it, before any answer can land: a passive effect would leave a gap.
  useLayoutEffect(() => {
    // StrictMode replay briefly exposes the cleaned-up signal to child effects;
    // replacing the controller reruns them with a live signal (development only).
    if (controller.signal.aborted) renew()
    return () => controller.abort()
  }, [controller, renew])
  const scope = useMemo(() => ({ spaceId, signal: controller.signal, actionUserId, actionRole }), [spaceId, controller, actionUserId, actionRole])
  return <Scope.Provider value={scope}><ShownRunsContext.Provider value={page ?? runs}>{children}</ShownRunsContext.Provider></Scope.Provider>
}

export const useConversationScope = () => useContext(Scope)

/** Already-scoped destinations pass through SpaceLink without changing URL active Space. */
export const ConversationLink = forwardRef<HTMLAnchorElement, LinkProps>(function ConversationLink({ to, ...props }, ref) {
  const { spaceId } = useConversationScope()
  return <SpaceLink ref={ref} to={typeof to === 'string' && spaceId ? spacePath(spaceId, to) : to} {...props} />
})
