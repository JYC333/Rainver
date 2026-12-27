import { Check, ChevronDown, Globe, Layers } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import type { SpaceWithMembership } from '../types/api'
import { spaceSwitchHref } from '../core/navigationScope'
import { useAppTranslation } from '../i18n'
import { spaceLabel } from '../core/useSpaceLabel'
import { cn } from '../lib/utils'
import { Button } from './ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from './ui/dropdown-menu'

export function SpaceSwitcher({ spaces, current, allSpaces, unavailable, compactOnPhone }: {
  spaces: SpaceWithMembership[]
  current?: SpaceWithMembership
  allSpaces: boolean
  compactOnPhone?: boolean
  unavailable?: boolean
}) {
  const { t } = useAppTranslation()
  const { pathname, search } = useLocation()
  const nameOf = (space: SpaceWithMembership) => spaceLabel(space, spaces, type => t(`space.${type}`))
  const label = allSpaces ? t('project_list.all_spaces') : !unavailable && current ? nameOf(current) : t('space.select')
  const Icon = allSpaces ? Globe : Layers

  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="outline" size="sm" className={cn('max-w-[46vw] gap-1.5 sm:max-w-56',
        compactOnPhone && 'max-md:h-11 max-md:max-w-28 max-md:px-2')}
        aria-label={t('space.switch')} title={label}>
        <Icon className="size-3.5 shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown className={cn('size-3 shrink-0', compactOnPhone && 'max-md:hidden')} />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 max-w-[calc(100vw-1rem)] overflow-y-auto">
      <DropdownMenuLabel>{t('space.spaces')}</DropdownMenuLabel>
      <DropdownMenuItem asChild>
        <Link to={spaceSwitchHref(pathname, search, undefined)} aria-current={allSpaces ? 'true' : undefined}>
          <Globe className="size-4 shrink-0" />
          {t('project_list.all_spaces')}
          {allSpaces && <Check className="ml-auto size-4 shrink-0" />}
        </Link>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {spaces.map(space => {
        const selected = !allSpaces && !unavailable && current?.id === space.id
        return <DropdownMenuItem key={space.id} asChild>
          <Link to={selected ? '.' : spaceSwitchHref(pathname, search, space)} onClick={selected ? event => event.preventDefault() : undefined}
            aria-current={selected ? 'true' : undefined}>
            <span className="min-w-0 flex-1 break-words">
              <span className="block font-medium">{nameOf(space)}</span>
              <span className="block text-xs text-muted-foreground">
                {t(`space.${space.type}`)} · {t(`space.role_${space.role}`, { defaultValue: space.role })}
              </span>
            </span>
            {selected && <Check className="size-4 shrink-0" />}
          </Link>
        </DropdownMenuItem>
      })}
    </DropdownMenuContent>
  </DropdownMenu>
}
