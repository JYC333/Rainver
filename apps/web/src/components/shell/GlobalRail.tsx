import type { ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Bot, PanelLeftOpen, PanelLeftClose } from 'lucide-react'
import { NavLinkOrInert } from '../../core/spaceNav'
import { cn } from '../../lib/utils'
import { AGENT_LINKS, RAIL_GROUPS, railItemActive, type RailItem } from '../../core/navigation'
import { railHref } from '../../core/navigationScope'
import { ReviewAttentionIndicator } from './ReviewAttentionIndicator'
import { AttentionBadge } from '../../modules/agent_work/AttentionIndicators'
import { useAppTranslation } from '../../i18n'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip'
import { NavigationMenuLinks, railLabelKey, type NavigationProps } from './NavigationMenuLinks'

function ApertureMark({ size = 22 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 512 512" style={{ flexShrink: 0 }}>
      <rect width="512" height="512" rx="96" fill="var(--card)" />
      <rect x="80" y="80" width="352" height="352" rx="48" fill="var(--background)" stroke="var(--border)" strokeWidth="8" />
      <path d="M 176 360 L 232 184 Q 256 132 280 184 L 336 360" fill="none" stroke="var(--primary)" strokeWidth="44" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="212" y1="288" x2="300" y2="288" stroke="var(--primary)" strokeWidth="44" strokeLinecap="round" />
      <circle cx="256" cy="288" r="18" fill="var(--accent-foreground)" />
    </svg>
  )
}

export function GlobalRail({
  expanded, onToggle, pendingReviewCount = 0, pendingReviewPartial = false, account, ...scope
}: NavigationProps & {
  expanded: boolean
  onToggle: () => void
  account?: ReactNode
}) {
  const { pathname } = useLocation()
  const { t } = useAppTranslation()
  const row = 'rail-row relative shrink-0 rounded-md transition-colors h-9'
  const selected = 'bg-accent text-accent-foreground'
  const unselected = 'text-muted-foreground hover:text-foreground hover:bg-card'

  function renderItem(item: RailItem) {
    const Icon = item.icon
    const label = t(railLabelKey(item), { defaultValue: item.label })
    const href = railHref(item, scope)
    const active = Boolean(href) && railItemActive(item, pathname)
    const content = <>
      <span className="relative justify-self-center">
        <Icon className="size-[18px]" />
        {item.id === 'agent-work' && <AttentionBadge dot />}
      </span>
      <span className="rail-label text-sm font-medium">{label}</span>
      {item.id === 'inbox' && <ReviewAttentionIndicator count={pendingReviewCount} partial={pendingReviewPartial} compact={!expanded} className={expanded ? 'mr-1' : 'left-[30px] right-auto'} />}
    </>
    if (item.id === 'calendar' && (scope.space || scope.spaces.length > 0) && !scope.unavailableSpace && !href) {
      return <Tooltip key={item.id}>
        <TooltipTrigger asChild>
          <button type="button" aria-label={label} aria-disabled="true" className={cn(row, 'text-muted-foreground opacity-50')}>
            {content}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right">{t('shell.calendar_unavailable')}</TooltipContent>
      </Tooltip>
    }
    return <NavLinkOrInert key={item.id} to={href} title={label} aria-label={label}
      aria-current={active ? 'page' : undefined} className={cn(row, active ? selected : unselected)}>
      {content}
    </NavLinkOrInert>
  }

  const toggleLabel = expanded ? t('shell.collapse_rail') : t('shell.expand_rail')
  const agentsActive = AGENT_LINKS.some(item => railItemActive(item, pathname))
  return <nav aria-label={t('shell.global_navigation')}
    data-expanded={expanded}
    className="global-rail hidden min-h-0 shrink-0 flex-col bg-canvas py-3 md:flex">
    <div className="rail-row h-9 shrink-0">
      <button type="button" onClick={onToggle} aria-expanded={expanded} aria-label={toggleLabel} title={toggleLabel}
        className="flex size-9 items-center justify-center justify-self-center rounded-md text-muted-foreground hover:bg-card hover:text-foreground">
        {expanded ? <PanelLeftClose className="size-[18px]" /> : <PanelLeftOpen className="size-[18px]" />}
      </button>
      <Link to="/home" tabIndex={expanded ? undefined : -1} aria-hidden={!expanded}
        className="rail-label flex items-center gap-2 font-semibold text-foreground"><ApertureMark />rainver</Link>
    </div>
    <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain pb-2">
      {RAIL_GROUPS.map((group, index) => <div key={group[0].id}
        className={cn('flex shrink-0 flex-col gap-0.5', index ? 'mt-2 border-t border-border/60 pt-2' : 'mt-2')}>
        {group.map(renderItem)}
      </div>)}
    </div>
    <div className="flex shrink-0 flex-col gap-1 border-t border-border/60 pt-2">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" title={t('nav.agents')} aria-label={t('nav.agents')} aria-current={agentsActive ? 'true' : undefined}
            className={cn(row, agentsActive ? selected : unselected)}>
            <Bot className="size-[18px] justify-self-center" />
            <span className="rail-label text-left text-sm font-medium">{t('nav.agents')}</span>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="end">
          <NavigationMenuLinks items={AGENT_LINKS} {...scope} />
        </DropdownMenuContent>
      </DropdownMenu>
      {account}
    </div>
  </nav>
}
