import { Ellipsis } from 'lucide-react'
import type { ReactNode } from 'react'
import type { MyNotesChange, MyNotesFolder, MyNotesProject } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { useAppTranslation } from '../../i18n'
import { cn } from '../../lib/utils'
import type { NotesPlace } from './notesPlaces'

/** What the workbench does with a place, wherever the place is shown. */
export interface PlaceActions {
  openPlace: (place: NotesPlace, newTab?: boolean) => void
  focus?: (place: NotesPlace) => void
  change: (change: MyNotesChange) => void
  editFolder: (parent: string | null, folder?: MyNotesFolder) => void
  manage?: (space: string, folder?: string) => void
  removeFolder?: (folder: MyNotesFolder) => void
  moveFolder?: (folder: MyNotesFolder) => void
  /** Begins the home of a folder that shows none, where the person may. */
  writeHome?: (place: NotesPlace) => void
  disabled: boolean
}

/** The menu of a folder or Project in the navigation and in the list. */
export function NotePlaceMenu({ place, name, folder, project, actions, open, onOpenChange, className }: {
  place: NotesPlace; name: string; folder?: MyNotesFolder; project?: MyNotesProject; actions: PlaceActions
  open: boolean; onOpenChange: (open: boolean) => void; className?: string
}) {
  const { t } = useAppTranslation()
  const { openPlace, focus, change, editFolder, manage, removeFolder, moveFolder, writeHome, disabled } = actions
  const item = (label: string, run: () => void): ReactNode => <DropdownMenuItem onSelect={run}>{t('knowledge_ui.workbench.' + label)}</DropdownMenuItem>
  const flag = (field: 'hidden' | 'pinned' | 'shortcut', enabled: boolean) => project &&
    change({ kind: 'project', id: project.id, space_id: project.space_id, field, enabled })
  return <DropdownMenu open={open} onOpenChange={onOpenChange}>
    <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" disabled={disabled} className={cn('pointer-coarse:size-[44px]', className)}
      aria-label={t(project ? 'knowledge_ui.workbench.projectActions' : 'knowledge_ui.workbench.folderActions', { name })}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {focus && item('focus', () => focus(place))}
      {item('openNewTab', () => openPlace(place, true))}
      {writeHome && !folder?.home_note_id && item('newHome', () => writeHome(place))}
      {project && <>
        <DropdownMenuSeparator />
        {item(project.pinned ? 'unpin' : 'pin', () => flag('pinned', !project.pinned))}
        {item('hide', () => flag('hidden', true))}
        {project.shortcut && item('removeShortcut', () => flag('shortcut', false))}
      </>}
      {folder && !project && place.kind === 'personal' && <>
        <DropdownMenuSeparator />
        {item('newSubfolder', () => editFolder(folder.id))}
        {item('renameFolder', () => editFolder(folder.parent_id, folder))}
        {manage && item('manageFolder', () => manage(folder.space_id, folder.id))}
        {moveFolder && item('moveFolder', () => moveFolder(folder))}
        {removeFolder && item('deleteFolder', () => removeFolder(folder))}
      </>}
    </DropdownMenuContent>
  </DropdownMenu>
}
