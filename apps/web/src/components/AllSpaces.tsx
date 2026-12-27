import { useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import type { AllSpacesSource } from '@rainver/protocol'
import { SpaceScope, useSpace } from '../contexts/SpaceContext'
import { useSpaceLabel } from '../core/useSpaceLabel'
import { useAppTranslation } from '../i18n'
import type { SpaceWithMembership } from '../types/api'
import { SpaceTypeIcon } from './SpaceBadge'
import { cn } from '../lib/utils'
import { Label } from './ui/label'
import { Select } from './ui/select'
import { Button, type ButtonProps } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from './ui/dropdown-menu'

/** Names the Spaces an all-Spaces list could not read, so an incomplete list never passes for the whole. */
export function PartialSpacesNotice({ sources, onRetry, message = 'space.partial' }: {
  sources: readonly Pick<AllSpacesSource, 'space_id' | 'status'>[] | undefined
  onRetry: () => void
  message?: 'space.partial' | 'space.search_partial' | 'space.boards_partial' | 'space.conversations_partial'
}) {
  const { t } = useAppTranslation()
  const label = useSpaceLabel()
  const failed = sources?.filter(source => source.status === 'failed') ?? []
  if (!failed.length) return null
  const names = failed.map(source => label(source.space_id) ?? t('space.unknown')).join(t('space.list_separator'))
  return <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
    <p className="min-w-0 flex-1 break-words">{t(message, { count: failed.length, names })}</p>
    <Button type="button" size="sm" variant="outline" className="max-md:min-h-[44px]" onClick={onRetry}>{t('space.retry')}</Button>
  </div>
}

/**
 * The create action of a page over all Spaces: nothing is created until the
 * person names the Space. Whether they may create it there is that Space's to
 * decide, as it is on the Space's own page.
 */
export function CreateInSpace({ children, onChoose, ...button }: Omit<ButtonProps, 'onClick'> & {
  children: ReactNode
  onChoose: (space: SpaceWithMembership) => void
}) {
  const { spaces } = useSpace()
  const { t } = useAppTranslation()
  const label = useSpaceLabel()
  if (!spaces.length) return null
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button {...button}>{children}<ChevronDown className="size-3.5" aria-hidden /></Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-64 max-w-[calc(100vw-1rem)] overflow-y-auto">
      <DropdownMenuLabel>{t('space.create_in')}</DropdownMenuLabel>
      {spaces.map(space => <DropdownMenuItem key={space.id} onSelect={() => onChoose(space)} className="max-md:min-h-[44px]">
        <SpaceTypeIcon type={space.type} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 break-words">
          <span className="block font-medium">{label(space.id)}</span>
          <span className="block text-xs text-muted-foreground">{t(`space.${space.type}`)} · {t(`space.role_${space.role}`, { defaultValue: space.role })}</span>
        </span>
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>
}

/** Which Space a form on a page over all Spaces acts in: none until the person names one. */
export function TargetSpaceSelect({ value, onChange, disabled, className }: {
  value: string | null
  onChange: (spaceId: string) => void
  disabled?: boolean
  className?: string
}) {
  const { spaces } = useSpace()
  const { t } = useAppTranslation()
  const label = useSpaceLabel()
  return <div className={cn('grid min-w-0 gap-1', className)}>
    <Label className="text-xs">{t('space.target')}</Label>
    <Select ariaLabel={t('space.target')} value={value ?? ''} disabled={disabled} onChange={onChange}
      options={[{ value: '', label: t('space.choose_target'), disabled: true }, ...spaces.map(space => ({ value: space.id, label: label(space.id) ?? space.name }))]} />
  </div>
}

/**
 * A form that acts in one Space, on a page that may be over all of them: there
 * it first asks which, and everything below then reads, writes and links in
 * that one. Choosing another starts the form afresh.
 */
export function InChosenSpace({ title, children }: { title: string; children: ReactNode }) {
  const { activeSpaceId } = useSpace()
  const [chosen, setChosen] = useState<string | null>(null)
  if (activeSpaceId) return <>{children}</>
  return <section aria-label={title} className="space-y-3 rounded-lg border border-border bg-card p-4">
    <h2 className="text-sm font-semibold">{title}</h2>
    <TargetSpaceSelect value={chosen} onChange={value => setChosen(value || null)} className="sm:max-w-xs" />
    {chosen && <SpaceScope key={chosen} spaceId={chosen}>{children}</SpaceScope>}
  </section>
}
