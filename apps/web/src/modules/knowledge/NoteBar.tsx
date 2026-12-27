import { useEffect, useRef, type ReactNode } from 'react'
import { ChevronRight, Ellipsis, Lock, Rows3, Star, Users } from 'lucide-react'
import type { MyNoteRow } from '@rainver/protocol'
import { ContentAccessControl } from '../../components/ContentAccessControl'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { phoneCompact } from '../../components/ui/phoneCompact'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'

/** What a surface with a bar above the open note gives its editor. */
export interface NoteBar {
  /** Where the editor of the note in front puts its state and tools. */
  slot: HTMLElement | null
  /** The surface's own controls for this note, between the two. */
  actions?: ReactNode
  /** The surface's own entries, below those of the editor. */
  menu?: ReactNode
}

const TOOLBAR_KEY = 'rainver:note-toolbar'
export function toolbarPinned() {
  try { return localStorage.getItem(TOOLBAR_KEY) === 'shown' } catch { return false }
}
export function pinToolbar(shown: boolean) {
  try { localStorage.setItem(TOOLBAR_KEY, shown ? 'shown' : 'hidden') } catch { /* Holds until the page closes. */ }
}

export function NoteBarMenu({ children, note }: { children: ReactNode; note?: string }) {
  const { t } = useAppTranslation()
  // Not modal: an entry may lead to a dialog, or to a place in the note, which then keeps the focus.
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" className={phoneCompact} aria-label={t('knowledge_ui.desk.actions')} title={t('knowledge_ui.desk.actions')}>
      <Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" onCloseAutoFocus={event => {
      const focused = document.activeElement
      if (focused && focused !== document.body && !(event.currentTarget as HTMLElement).contains(focused)) event.preventDefault()
    }} className="max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-52 overflow-y-auto">
      {children}
      {note && <DropdownMenuLabel className="font-normal normal-case tracking-normal">{note}</DropdownMenuLabel>}
    </DropdownMenuContent>
  </DropdownMenu>
}

type DisplayMode = 'document' | 'outline' | null
export function NoteDisplayMenu({ mode, change }: { mode: DisplayMode | undefined; change: (mode: DisplayMode) => void }) {
  const { t } = useAppTranslation()
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger><Rows3 className="size-4" />{t('knowledge_ui.note_input.display_mode')}</DropdownMenuSubTrigger>
    <DropdownMenuSubContent>
      {(['inherit', 'document', 'outline'] as const).map(name => <DropdownMenuCheckboxItem key={name} checked={(mode ?? 'inherit') === name}
        onSelect={() => change(name === 'inherit' ? null : name)}>{t('knowledge_ui.note_input.mode_' + name)}</DropdownMenuCheckboxItem>)}
    </DropdownMenuSubContent>
  </DropdownMenuSub>
}

/** Escape closes the panel beside the text, unless a menu, a dialog or the editor took the key. */
export function useEscape(open: boolean, close: () => void) {
  const latest = useRef(close)
  useEffect(() => { latest.current = close })
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) latest.current() }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open])
}

/** The place above an open note: where it belongs, its title, and what can be done with it. */
export function NoteBarFrame({ leading, scope, openScope, title, slot }: {
  leading?: ReactNode; scope: string; openScope: () => void; title: string; slot: (element: HTMLElement | null) => void
}) {
  return <div data-note-bar="" className="flex h-12 shrink-0 items-center gap-1 border-b border-border px-2 md:px-4">
    {leading}
    <div className="flex min-w-0 flex-1 items-center gap-1 text-sm max-md:hidden">
      <Button size="sm" variant="ghost" className="min-w-0 max-w-[45%] shrink-0 px-1.5 text-sm font-normal" onClick={openScope}><span className="truncate">{scope}</span></Button>
      <ChevronRight aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{title}</span>
    </div>
    <div ref={slot} className="ms-auto flex shrink-0 items-center gap-1" />
  </div>
}

export function NoteBarActions({ note, star, changed }: { note: MyNoteRow; star?: () => void; changed: () => void }) {
  const { t } = useAppTranslation()
  const title = note.title.trim() || t('knowledge_ui.mine.untitled')
  const reach = note.visibility === 'private' ? 'only_me' : note.visibility === 'selected_users' ? 'selected_people' : note.project_id ? 'in_project' : 'whole_space'
  const Icon = reach === 'only_me' ? Lock : Users
  const label = <><Icon aria-hidden className="size-3.5" /><span className="max-sm:sr-only">{t('access_ui.' + reach)}</span></>
  return <>
    {note.visibility && <ContentAccessControl resourceType="space_object" resourceId={note.id} spaceId={note.space_id} ownerUserId={note.owner_user_id ?? null} onUpdated={changed}
      fallback={<span className="inline-flex items-center gap-1 px-1.5 text-xs text-muted-foreground">{label}</span>}
      trigger={<Button size="sm" variant="outline" className={cn('rounded-full font-normal', phoneCompact)} title={t('access_ui.open')}>{label}</Button>} />}
    {star && <Button variant="ghost" size="icon-sm" className={phoneCompact} aria-pressed={note.favorite} onClick={star}
      aria-label={t(note.favorite ? 'knowledge_ui.mine.remove' : 'knowledge_ui.mine.star', { title })}>
      <Star className={cn('size-4', note.favorite && 'fill-primary text-primary')} /></Button>}
  </>
}
