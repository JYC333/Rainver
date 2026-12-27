import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { NavLinkOrInert } from '../../core/spaceNav'
import { Ellipsis, SlidersHorizontal } from 'lucide-react'
import { cn } from '../../lib/utils'
import { AGENT_LINKS, INFORMATION_LINKS, INBOX_LINKS, RAIL_ITEMS, railItemActive, type RailItem } from '../../core/navigation'
import { asksForSpace, railHref } from '../../core/navigationScope'
import { ReviewAttentionIndicator } from './ReviewAttentionIndicator'
import { AttentionBadge } from '../../modules/agent_work/AttentionIndicators'
import { Dialog, DialogTrigger, DialogContent, DialogTitle, DialogClose } from '../ui/dialog'
import { Button } from '../ui/button'
import { useAppTranslation } from '../../i18n'
import { spaceLabel } from '../../core/useSpaceLabel'
import { railLabelKey, type NavigationProps } from './NavigationMenuLinks'
import { availableShortcuts, MobileShortcuts, readMobileShortcuts, saveMobileShortcuts } from './MobileShortcuts'

export function MobileTabBar({
  userId, pendingReviewCount = 0, pendingReviewPartial = false, ...scope
}: NavigationProps & { userId?: string }) {
  const { pathname } = useLocation()
  const { t } = useAppTranslation()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const editHeading = useRef<HTMLHeadingElement>(null)
  const customizeButton = useRef<HTMLButtonElement>(null)
  const returningFromEditor = useRef(false)
  useEffect(() => {
    if (editing) editHeading.current?.focus()
    else if (returningFromEditor.current && open) customizeButton.current?.focus()
    if (!editing) returningFromEditor.current = false
  }, [editing, open])
  const [ids, setIds] = useState(() => readMobileShortcuts(userId))
  const tabs = availableShortcuts(ids, scope)
  const pinned = new Set(tabs.map(item => item.id))
  const overflow = RAIL_ITEMS.filter(item => !pinned.has(item.id))
  const spaceLinks = scope.space || scope.allSpaces ? [...INBOX_LINKS, ...INFORMATION_LINKS] : []
  const hrefFor = (item: RailItem) => railHref(item, scope)
  const isActive = (item: RailItem) => Boolean(hrefFor(item)) && railItemActive(item, pathname)
  const moreActive = !tabs.some(isActive) && [...overflow, ...spaceLinks, ...AGENT_LINKS].some(isActive)
  const labelFor = (item: RailItem) => t(railLabelKey(item), { defaultValue: item.label })

  function moreLink(item: RailItem) {
    const Icon = item.icon
    const href = hrefFor(item)
    return href && <DialogClose key={item.id} asChild>
      <NavLinkOrInert to={href} aria-label={labelFor(item)} aria-current={railItemActive(item, pathname) ? 'page' : undefined}
        className="flex min-h-[44px] min-w-0 items-center gap-2 rounded-md px-2 text-sm hover:bg-accent aria-[current=page]:bg-accent">
        <span className="relative shrink-0">
          <Icon className="size-[18px]" />
          {item.id === 'agent-work' && <AttentionBadge dot />}
        </span>
        <span className="min-w-0 break-words">{labelFor(item)}
          {asksForSpace(item, scope) && <span className="block text-xs text-muted-foreground">{t('space.choose_hint')}</span>}
        </span>
        {(item.id === 'inbox' || item.id === 'review') && <ReviewAttentionIndicator count={pendingReviewCount} partial={pendingReviewPartial} />}
      </NavLinkOrInert>
    </DialogClose>
  }

  return <nav aria-label={t('shell.primary_navigation')}
    className="grid shrink-0 grid-cols-5 border-t border-border bg-card md:hidden"
    style={{ paddingBottom: 'max(0px, calc(var(--app-safe-bottom) - var(--app-pwa-keyboard-inset, 0px)))' }}>
    {tabs.map(item => {
      const Icon = item.icon
      const label = item.id === 'agent-work' ? t('shell.mobile_conversations') : labelFor(item)
      const active = isActive(item)
      return <NavLinkOrInert key={item.id} to={hrefFor(item)} title={label} aria-label={label}
        aria-current={active ? 'page' : undefined}
        className={cn('flex min-h-[44px] min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs font-medium transition-colors',
          active ? 'bg-accent/50 text-accent-foreground' : 'text-muted-foreground hover:text-foreground')}>
        <span className="relative">
          <Icon className="size-[18px]" />
          {item.id === 'agent-work' && <AttentionBadge dot />}
          {item.id === 'inbox' && <ReviewAttentionIndicator count={pendingReviewCount} partial={pendingReviewPartial} compact className="-right-1 -top-0.5" />}
        </span>
        <span className="max-w-full truncate">{label}</span>
      </NavLinkOrInert>
    })}
    <Dialog open={open} onOpenChange={isOpen => { setOpen(isOpen); setEditing(false) }}>
      <DialogTrigger asChild>
        <button type="button" aria-label={t('nav.more')} aria-current={moreActive ? 'true' : undefined}
          className={cn('flex min-w-0 flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-xs font-medium',
            moreActive ? 'bg-accent/50 text-accent-foreground' : 'text-muted-foreground hover:text-foreground')}>
          <span className="relative">
            <Ellipsis className="size-[18px]" />
            {!pinned.has('agent-work') && <AttentionBadge dot />}
            {!pinned.has('inbox') && <ReviewAttentionIndicator count={pendingReviewCount} partial={pendingReviewPartial} compact className="-left-1 right-auto -top-0.5" />}
          </span>
          <span className="max-w-full truncate">{t('nav.more')}</span>
        </button>
      </DialogTrigger>
      <DialogContent slideFromCenter={false} aria-describedby={undefined} className="max-h-[85dvh] overflow-y-auto max-sm:w-[calc(100%-2rem)]">
        <DialogTitle ref={editHeading} tabIndex={editing ? -1 : undefined} className="mb-3 pr-6">{t(editing ? 'shell.mobile_customize' : 'nav.more')}</DialogTitle>
        {editing && userId ? <MobileShortcuts ids={ids} scope={scope} onCancel={() => { returningFromEditor.current = true; setEditing(false) }} onSave={next => {
          if (!saveMobileShortcuts(userId, next)) return false
          setIds(next)
          returningFromEditor.current = true
          setEditing(false)
          return true
        }} /> : <div className="space-y-3">
          {userId && <Button ref={customizeButton} type="button" variant="outline" className="min-h-[44px]" onClick={() => setEditing(true)}>
            <SlidersHorizontal className="size-4" />{t('shell.mobile_customize')}
          </Button>}
          <nav aria-label={t('nav.more')} className="divide-y divide-border">
            <div className="grid grid-cols-2 gap-x-1 pb-2">{overflow.map(moreLink)}</div>
            {spaceLinks.length > 0 && <div className="py-2">
              <p className="px-2 text-xs text-muted-foreground">{scope.allSpaces ? t('project_list.all_spaces') : scope.space && spaceLabel(scope.space, scope.spaces, type => t(`space.${type}`))}</p>
              <div className="grid grid-cols-2 gap-x-1">{spaceLinks.map(moreLink)}</div>
            </div>}
            <div className="pt-2">
              <p className="px-2 text-xs text-muted-foreground">{t('nav.agents')}</p>
              <div className="grid grid-cols-2 gap-x-1">{AGENT_LINKS.map(moreLink)}</div>
            </div>
          </nav>
        </div>}
      </DialogContent>
    </Dialog>
  </nav>
}
