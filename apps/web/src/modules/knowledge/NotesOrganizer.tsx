import { ChevronDown, ChevronRight, Ellipsis, Folder, FolderPlus, Pin, Plus } from 'lucide-react'
import type { MyNotesChange, MyNotesFolder, MyNotesOrganizer, MyNoteTarget } from '@rainver/protocol'
import { Button } from '../../components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../components/ui/dropdown-menu'
import { useAppTranslation } from '../../i18n'
import { compareFolders } from './notes-tree/model'
import { cn } from '../../lib/utils'

export type NotesView =
  | { kind: 'all' | 'recent' | 'favorites' | 'archive' | 'trash' }
  | { kind: 'source'; space: string; folder: string }
  | { kind: 'personal'; folder: string }
  | { kind: 'project'; project: string; folder?: string }

interface Props {
  catalog: MyNotesOrganizer
  view: NotesView
  disabled: boolean
  manage?: (space: string, folder?: string) => void
  removeFolder?: (folder: MyNotesFolder) => void
  moveFolder?: (folder: MyNotesFolder) => void
  dragNote: () => MyNoteTarget | null
  select: (view: NotesView) => void
  change: (change: MyNotesChange) => void
  editFolder: (parent: string | null, folder?: MyNotesFolder) => void
}

export function NotesOrganizer({ catalog, view, select, change, dragNote, editFolder, manage, removeFolder, moveFolder, disabled }: Props) {
  const { t } = useAppTranslation()
  const personal = catalog.folders.filter(folder => !folder.project_id)
  const projectFolders = catalog.folders.filter(folder => folder.project_id)
  const visible = catalog.projects.filter(project => !project.hidden &&
    (project.shortcut || project.pinned || projectFolders.some(folder => folder.project_id === project.id)))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned))
  const available = catalog.projects.filter(project => !visible.includes(project))

  function folders(rows: MyNotesFolder[], parent: string | null, level = 0) {
    if (level > rows.length) return null
    return rows.filter(folder => folder.parent_id === parent)
      .sort(compareFolders).map(folder => {
      const selected = (view.kind === 'personal' || view.kind === 'project') && view.folder === folder.id
      const isPersonal = !folder.project_id
      return <li key={folder.id}>
        <div className="group flex items-center gap-1" style={{ paddingInlineStart: Math.min(level, 8) * 12 }}
          onDragOver={isPersonal ? event => {
            if (!dragNote()) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'link'
          } : undefined}
          onDrop={isPersonal ? event => {
            const note = dragNote()
            if (!note) return
            event.preventDefault()
            change({ kind: 'place', note, folder: folder.id })
          } : undefined}>
          <Button variant={selected ? 'secondary' : 'ghost'} size="sm" aria-pressed={selected}
            className="min-w-0 flex-1 justify-start"
            onClick={() => select(folder.project_id
              ? { kind: 'project', project: folder.project_id, folder: folder.id }
              : { kind: 'personal', folder: folder.id })}>
            <Folder className="size-4 shrink-0" /><span className="truncate">{folder.name}</span>
          </Button>
          {isPersonal && <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" className="size-8 shrink-0" disabled={disabled} aria-label={t('knowledge_ui.workbench.folderActions', { name: folder.name })}>
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => editFolder(folder.id)}>{t('knowledge_ui.workbench.newSubfolder')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => editFolder(folder.parent_id, folder)}>{t('knowledge_ui.workbench.renameFolder')}</DropdownMenuItem>
              {manage && <DropdownMenuItem onSelect={() => manage(folder.space_id, folder.id)}>{t('knowledge_ui.workbench.manageFolder')}</DropdownMenuItem>}
              {moveFolder && <DropdownMenuItem onSelect={() => moveFolder(folder)}>{t('knowledge_ui.workbench.moveFolder')}</DropdownMenuItem>}
              {removeFolder && <DropdownMenuItem onSelect={() => removeFolder(folder)}>{t('knowledge_ui.workbench.deleteFolder')}</DropdownMenuItem>}
            </DropdownMenuContent>
          </DropdownMenu>}
        </div>
        <ul>{folders(rows, folder.id, level + 1)}</ul>
      </li>
    })
  }

  return <nav aria-label={t('knowledge_ui.workbench.organizer')} className="space-y-3 px-2 py-2">
    <div className="grid grid-cols-2 gap-1">
      {(['all', 'recent', 'favorites', 'archive', 'trash'] as const).map(kind =>
        <Button key={kind} size="sm" className="justify-start"
          variant={view.kind === kind ? 'secondary' : 'ghost'} aria-pressed={view.kind === kind}
          onClick={() => select({ kind })}>{t(`knowledge_ui.workbench.${kind}`)}</Button>)}
    </div>

    <section>
      {manage && <Button size="sm" variant="outline" className="w-full" disabled={disabled} onClick={() => manage(catalog.personal_space_id ?? catalog.spaces[0]?.id ?? '')}>
        {t('knowledge_ui.workbench.manageSources')}
      </Button>}
      {catalog.inbox && <Button size="sm" variant={view.kind === 'source' && view.folder === catalog.inbox.id ? 'secondary' : 'ghost'}
        className="w-full justify-start" onClick={() => select({ kind: 'source', space: catalog.inbox!.space_id, folder: catalog.inbox!.id })}>
        {catalog.inbox.name}
      </Button>}
      <div className="flex items-center justify-between px-2">
        <h2 className="text-xs font-medium text-muted-foreground">{t('knowledge_ui.workbench.personalFolders')}</h2>
        <Button variant="ghost" size="icon" className="size-8" disabled={disabled || !catalog.personal_space_id}
          aria-label={t('knowledge_ui.workbench.newFolder')} onClick={() => editFolder(null)}><FolderPlus className="size-4" /></Button>
      </div>
      <ul>{folders(personal, null)}</ul>
    </section>

    <section>
      <div className="flex items-center justify-between px-2">
        <h2 className="text-xs font-medium text-muted-foreground">{t('knowledge_ui.workbench.projectFolders')}</h2>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8" disabled={!available.length}
              aria-label={t('knowledge_ui.workbench.addProject')}><Plus className="size-4" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="max-h-72 overflow-auto">
            {available.map(project => <DropdownMenuItem key={project.id} onSelect={() => {
              change({ kind: 'project', id: project.id, space_id: project.space_id,
                field: project.hidden ? 'hidden' : 'shortcut', enabled: !project.hidden })
            }}>{project.name}<span className="text-xs text-muted-foreground">{catalog.spaces.find(space => space.id === project.space_id)?.name}</span></DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ul>{visible.map(project => {
        const projectChange = (field: 'collapsed' | 'hidden' | 'pinned' | 'shortcut', enabled: boolean) =>
          change({ kind: 'project', id: project.id, space_id: project.space_id, field, enabled })
        const selected = view.kind === 'project' && view.project === project.id && !view.folder
        return <li key={project.id}>
          <div className="flex items-center">
            <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-expanded={!project.collapsed}
              aria-label={t('knowledge_ui.workbench.toggleProject', { name: project.name })}
              onClick={() => projectChange('collapsed', !project.collapsed)}>
              {project.collapsed ? <ChevronRight className="size-4" /> : <ChevronDown className="size-4" />}
            </Button>
            <Button size="sm" className={cn('min-w-0 flex-1 justify-start gap-1', project.pinned && 'text-primary')}
              variant={selected ? 'secondary' : 'ghost'} aria-pressed={selected}
              title={catalog.spaces.find(space => space.id === project.space_id)?.name}
              onClick={() => select({ kind: 'project', project: project.id })}>
              {project.pinned && <Pin className="size-3 shrink-0" />}<span className="truncate">{project.name}</span>
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" className="size-8 shrink-0"
                aria-label={t('knowledge_ui.workbench.projectActions', { name: project.name })}><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => projectChange('pinned', !project.pinned)}>
                  {t(project.pinned ? 'knowledge_ui.workbench.unpin' : 'knowledge_ui.workbench.pin')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => projectChange('hidden', true)}>{t('knowledge_ui.workbench.hide')}</DropdownMenuItem>
                {project.shortcut && <DropdownMenuItem onSelect={() => projectChange('shortcut', false)}>
                  {t('knowledge_ui.workbench.removeShortcut')}
                </DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {!project.collapsed && <ul className="ps-4">{folders(projectFolders.filter(folder => folder.project_id === project.id), null)}</ul>}
        </li>
      })}</ul>
    </section>
  </nav>
}
