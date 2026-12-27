import { ArrowDown, ArrowUp } from 'lucide-react'
import type { MyNoteRow, MyNotesChange, MyNotesOrganizer } from '@rainver/protocol'
import {
  DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger,
} from '../../components/ui/dropdown-menu'
import { useAppTranslation } from '../../i18n'
import { noteAddress } from './notesPlaces'
import { transferKey, useNoteMarkdownExport } from './NoteMarkdownTransfer'

export type LifecycleAction = 'archive' | 'restore' | 'trash'

/** What a person can do with one note of the list, in its row and above its text. */
export function NoteRowMenu({ note, catalog, change, manage, lifecycle, local, personalFolder, move, newSubnote }: {
  note: MyNoteRow
  catalog: MyNotesOrganizer
  change: (change: MyNotesChange) => void
  manage: (note: MyNoteRow) => void
  lifecycle: (note: MyNoteRow, action: LifecycleAction) => void
  /** Read from this device, where the source cannot be reached. */
  local?: boolean
  personalFolder?: string | null
  move?: { up?: () => void; down?: () => void }
  /** Writes a note under this one, which becomes a folder with it. */
  newSubnote?: (note: MyNoteRow) => void
}) {
  const { t } = useAppTranslation()
  const markdown = useNoteMarkdownExport()
  const target = { id: note.id, space_id: note.space_id }
  const active = !note.status || note.status === 'active'
  const folders = catalog.folders.filter(row => !row.project_id)
  return <>
    {active && note.can_edit && !local && newSubnote && <DropdownMenuItem onSelect={() => newSubnote(note)}>{t('knowledge_ui.workbench.newSubnote')}</DropdownMenuItem>}
    <DropdownMenuItem onSelect={() => window.open(noteAddress(note), '_blank', 'noopener')}>{t('knowledge_ui.workbench.openNewTab')}</DropdownMenuItem>
    {active && <DropdownMenuItem onSelect={() => change({ kind: 'favorite', enabled: !note.favorite, note: target })}>
      {t(note.favorite ? 'knowledge_ui.workbench.unfavorite' : 'knowledge_ui.workbench.favorite')}
    </DropdownMenuItem>}
    {active && folders.length > 0 && <DropdownMenuSub>
      <DropdownMenuSubTrigger>{t('knowledge_ui.workbench.addToFolder')}</DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-72 overflow-auto">
        {folders.map(folder => <DropdownMenuItem key={folder.id} onSelect={() => change({ kind: 'place', note: target, folder: folder.id })}>
          {folderLabel(folder.id, catalog)}
        </DropdownMenuItem>)}
      </DropdownMenuSubContent>
    </DropdownMenuSub>}
    {active && note.can_edit && !local && <DropdownMenuItem onSelect={() => manage(note)}>{t('knowledge_ui.workbench.fileOriginal')}</DropdownMenuItem>}
    {move && <>
      <DropdownMenuItem disabled={!move.up} onSelect={move.up}><ArrowUp className="size-4" />{t('knowledge_ui.workbench.moveUp')}</DropdownMenuItem>
      <DropdownMenuItem disabled={!move.down} onSelect={move.down}><ArrowDown className="size-4" />{t('knowledge_ui.workbench.moveDown')}</DropdownMenuItem>
    </>}
    {personalFolder && <DropdownMenuItem onSelect={() => change({ kind: 'remove', note: target, folder: personalFolder })}>{t('knowledge_ui.workbench.removeFromFolder')}</DropdownMenuItem>}
    {!local && note.status !== 'deleted' && <DropdownMenuItem disabled={markdown.busy}
      onSelect={() => void markdown.download({ notes: [target] })}>{t(transferKey('exportNote'))}</DropdownMenuItem>}
    {note.can_edit && <DropdownMenuSeparator />}
    {note.can_edit && <DropdownMenuItem onSelect={() => lifecycle(note, active ? 'archive' : 'restore')}>
      {t(active ? 'knowledge_ui.workbench.archiveOriginal' : 'knowledge_ui.workbench.restoreOriginal')}
    </DropdownMenuItem>}
    {note.can_edit && note.status !== 'deleted' && <DropdownMenuItem className="text-destructive" onSelect={() => lifecycle(note, 'trash')}>
      {t('knowledge_ui.workbench.trashOriginal')}
    </DropdownMenuItem>}
    {!active && !note.can_edit && <DropdownMenuItem disabled>{t('knowledge_ui.workbench.readOnly')}</DropdownMenuItem>}
  </>
}

export function folderLabel(id: string, catalog: MyNotesOrganizer) {
  const names: string[] = []
  const visited = new Set<string>()
  let folder = catalog.folders.find(row => row.id === id)
  while (folder && !visited.has(folder.id)) {
    visited.add(folder.id)
    names.unshift(folder.name)
    folder = catalog.folders.find(row => row.id === folder?.parent_id)
  }
  return names.join(' / ')
}
