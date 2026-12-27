import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ChevronRight, Folder, FolderGit2, Search } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { Input } from '../../../components/ui/input'
import { Select } from '../../../components/ui/select'
import { SpaceLink, useSpaceNavigate } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import type { ProjectFolder, WorkspaceLocation } from '../../../types/api'
import { useDescribeFolder } from './folderPlaces'

export const READING_PLACE = 'reading'

/** Chooses what to browse. It never says where an Agent works: a conversation keeps its own Folder. */
export function LocationSwitcher({ value, folders, locations, onChange, className }: {
  value: string
  folders: readonly ProjectFolder[]
  locations: ReadonlyMap<string, WorkspaceLocation | null>
  onChange: (value: string) => void
  className?: string
}) {
  const { t } = useAppTranslation()
  const describe = useDescribeFolder()
  return <Select value={value} onChange={onChange} className={className} ariaLabel={folders.some(folder => folder.id === value) ? undefined : t('materials.location')} options={[
    { value: READING_PLACE, label: t('materials.reading'), description: t('materials.kept.managed'), groupLabel: t('materials.saved_group') },
    ...folders.map(folder => ({ value: folder.id, label: folder.name, description: describe(folder, locations.get(folder.id)), groupLabel: t('materials.folder_group') })),
  ]} />
}

/** One search over reading materials and the files of every Folder, from either sidebar. */
export function MaterialsSearchForm({ projectId }: { projectId: string }) {
  const { t } = useAppTranslation()
  const navigate = useSpaceNavigate()
  const [params] = useSearchParams()
  const applied = params.get('tab') === 'search' ? params.get('q') ?? '' : ''
  const [query, setQuery] = useState(applied)
  useEffect(() => setQuery(applied), [applied])
  return <form role="search" className="relative" onSubmit={event => {
    event.preventDefault()
    const q = query.trim()
    if (q) navigate(`/projects/${projectId}/sources?${new URLSearchParams({ tab: 'search', q })}`)
  }}>
    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
    <Input type="search" value={query} maxLength={200} enterKeyHint="search" onChange={event => setQuery(event.target.value)}
      aria-label={t('materials.search')} placeholder={t('materials.search')} className="h-9 pl-8 max-md:h-[44px]" />
  </form>
}

/** To the Folders' own page, or to connecting the first one for someone who may; anyone else is told there is none. */
export function ManageFolders({ projectId, any, canWrite }: { projectId: string; any: boolean; canWrite: boolean }) {
  const { t } = useAppTranslation()
  if (!any && !canWrite) return <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('materials.no_folders')}</p>
  return <Button asChild size="sm" variant="ghost" className="w-full justify-start px-2 text-muted-foreground max-md:min-h-[44px]">
    <SpaceLink to={`/projects/${projectId}/files${any ? '' : '?setup=folder'}`}>{t(any ? 'materials.manage_folders' : 'materials.connect_folder')}</SpaceLink>
  </Button>
}

/** The Folders as rows: a phone's way in, where the next screen is that Folder's own list. */
export function FolderRows({ projectId, folders, locations, canWrite }: { projectId: string; canWrite: boolean; folders: readonly ProjectFolder[]; locations: ReadonlyMap<string, WorkspaceLocation | null> }) {
  const { t } = useAppTranslation()
  const describe = useDescribeFolder()
  return <nav aria-label={t('materials.folder_group')} className="space-y-0.5 border-t border-border pt-3">
    <p className="px-2 pb-1 text-xs text-muted-foreground">{t('materials.folder_group')}</p>
    {folders.map(folder => {
      const Icon = folder.repo_url || locations.get(folder.id)?.branch ? FolderGit2 : Folder
      return <SpaceLink key={folder.id} to={`/projects/${projectId}/files?folder=${folder.id}`} className="flex min-h-[44px] items-center gap-2.5 rounded-md px-2 py-1.5 hover:bg-accent">
        <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1"><span className="block truncate text-sm">{folder.name}</span>
          <span className="block truncate text-xs text-muted-foreground">{describe(folder, locations.get(folder.id))}</span></span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      </SpaceLink>
    })}
    <ManageFolders projectId={projectId} any={folders.length > 0} canWrite={canWrite} />
  </nav>
}
