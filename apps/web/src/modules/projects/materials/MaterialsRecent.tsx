import { useMemo } from 'react'
import { File } from 'lucide-react'
import { Button } from '../../../components/ui/button'
import { SpaceLink } from '../../../core/spaceNav'
import { useAppTranslation } from '../../../i18n'
import { formatDateTime } from '../../../i18n/format'
import type { ProjectFolder, WorkspaceLocation } from '../../../types/api'
import { projectReaderHref } from '../../library/readingLinks'
import { useReading } from '../../library/useReading'
import { useDescribeFolder } from './folderPlaces'
import { Failed, Group, list, note, ReadingRow, row, Searching } from './MaterialsSearch'
import { readableRecentFiles } from './recentFiles'

/**
 * What this person opened last, which is not what arrived last. Reading materials come from the reading state the
 * server already keeps for them, through the list's own access checks; files from this browser, in the Folders
 * they read now (`folders` is null until that is known). Opening either one checks access again.
 */
export function MaterialsRecent({ space, user, projectId, folders, locations }: {
  space: string; user: string; projectId: string; folders: readonly ProjectFolder[] | null; locations: ReadonlyMap<string, WorkspaceLocation | null>
}) {
  const { t } = useAppTranslation()
  const describe = useDescribeFolder()
  const feed = useReading(space, projectId, 'all', '', 10, undefined, 'opened')
  const files = useMemo(() => folders && readableRecentFiles({ userId: user, spaceId: space, projectId }, new Set(folders.map(folder => folder.id))), [folders, user, space, projectId])
  return <div className="space-y-6">
    <Group title={t('materials.reading')} detail={t('materials.recent_reading_hint')}>
      {feed.error ? <Failed text={t('materials.recent_failed')} retry={feed.retry} />
        : !feed.page ? <Searching text={t('materials.recent_loading')} />
        : feed.page.items.length === 0 ? <p className={note}>{t('materials.recent_reading_empty')}</p>
        : <ul className={list}>{feed.page.items.map(item => <ReadingRow key={item.key} item={item} href={projectReaderHref(projectId, item.source_item_id, `/projects/${projectId}/sources?tab=recent`)}
          detail={item.opened_at && t('materials.opened_at', { at: formatDateTime(item.opened_at) })} />)}</ul>}
      {feed.page?.next_cursor && <Button size="sm" variant="ghost" className="max-md:min-h-[44px]" disabled={feed.loading} onClick={() => void feed.more()}>{t('materials.more')}</Button>}
    </Group>
    <Group title={t('materials.folder_group')} detail={t('materials.recent_files_hint')}>
      {files && (files.length === 0 ? <p className={note}>{t('materials.recent_files_empty')}</p>
        : <ul className={list}>{files.map(file => {
          const folder = folders!.find(item => item.id === file.folderId)!
          return <li key={`${file.folderId}:${file.path}`}><SpaceLink className={row} to={`/projects/${projectId}/files?${new URLSearchParams({ folder: file.folderId, path: file.path })}`}>
            <File className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1"><span className="block break-all text-sm">{file.path}</span>
              <span className="block break-all text-xs text-muted-foreground">{folder.name} · {describe(folder, locations.get(folder.id))}</span>
              <span className="block text-xs text-muted-foreground">{t('materials.opened_at', { at: formatDateTime(file.at) })}</span></span>
          </SpaceLink></li>
        })}</ul>)}
    </Group>
  </div>
}
