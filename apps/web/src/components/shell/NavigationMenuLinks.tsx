import { Link, useLocation } from 'react-router-dom'
import { railItemActive, type RailItem } from '../../core/navigation'
import { asksForSpace, railHref, type NavigationScope } from '../../core/navigationScope'
import { useAppTranslation } from '../../i18n'
import { DropdownMenuItem } from '../ui/dropdown-menu'

export function railLabelKey(item: RailItem) {
  return item.id === 'agents' ? 'scene.my_agents' : `nav.${item.id.replace(/-/g, '_')}`
}

export interface NavigationProps extends NavigationScope {
  pendingReviewCount?: number
  /** Some Space could not be counted: the count is a lower bound. */
  pendingReviewPartial?: boolean
}

export function NavigationMenuLinks({ items, ...scope }: NavigationProps & { items: readonly RailItem[] }) {
  const { t } = useAppTranslation()
  const { pathname } = useLocation()
  return items.map(item => {
    const href = railHref(item, scope)
    const Icon = item.icon
    return href && <DropdownMenuItem key={item.id} asChild>
      <Link to={href} aria-current={railItemActive(item, pathname) ? 'page' : undefined}
        className="max-md:min-h-[44px] aria-[current=page]:bg-accent">
        <Icon className="size-4 shrink-0" />
        <span className="min-w-0 break-words">{t(railLabelKey(item), { defaultValue: item.label })}
          {asksForSpace(item, scope) && <span className="block text-xs text-muted-foreground">{t('space.choose_hint')}</span>}
        </span>
      </Link>
    </DropdownMenuItem>
  })
}
