import { useEffect, useRef, useState } from 'react'
import { projectFoldersApi } from '../../../api/client'
import { useAppTranslation } from '../../../i18n'
import type { ProjectFolder, WorkspaceLocation } from '../../../types/api'

export const activeLocation = (locations: readonly WorkspaceLocation[]) => locations.find(location => location.status === 'active') ?? null

/** Every Folder of the Project this person may read. */
export async function listProjectFolders(projectId: string, current: () => boolean = () => true): Promise<ProjectFolder[] | null> {
  const limit = 200
  const collected = new Map<string, ProjectFolder>()
  for (let offset = 0; ; offset += limit) {
    const page = await projectFoldersApi.list(projectId, { limit: String(limit), ...(offset > 0 ? { offset: String(offset) } : {}) })
    if (!current()) return null
    for (const folder of page.items) collected.set(folder.id, folder)
    if (page.items.length < limit || offset + page.items.length >= page.total) return [...collected.values()]
  }
}

/** Where each Folder is kept. A Folder whose location cannot be read is just described by what is known without it. */
export function useFolderLocations(projectId: string, folders: readonly ProjectFolder[], except?: string) {
  const asked = useRef(new Set<string>())
  const [known, setKnown] = useState<ReadonlyMap<string, WorkspaceLocation | null>>(new Map())
  const wanted = folders.filter(folder => folder.id !== except).map(folder => folder.id).join(' ')
  const project = useRef(projectId)
  if (project.current !== projectId) { project.current = projectId; asked.current = new Set() }
  useEffect(() => {
    for (const id of wanted.split(' ').filter(id => id && !asked.current.has(id))) {
      asked.current.add(id)
      projectFoldersApi.locations(projectId, id).then(rows => {
        if (project.current === projectId) setKnown(current => new Map(current).set(id, activeLocation(rows)))
      }, () => undefined)
    }
  }, [projectId, wanted])
  return known
}

/**
 * What tells one place from another of the same name: who keeps it, whether it
 * is a repository, and its path. Reading it changes nothing about where Agents work.
 */
export function useDescribeFolder() {
  const { t } = useAppTranslation()
  return (folder: ProjectFolder, location?: WorkspaceLocation | null): string => {
    const git = Boolean(folder.repo_url || location?.branch || location?.git_head)
    return [
      folder.system_managed ? t('materials.kept.managed') : location?.execution_host_kind === 'remote' ? location.host_name ?? t('materials.kept.computer') : t('materials.kept.server'),
      git && 'Git',
      location?.execution_host_kind === 'remote' && !location.host_online && t('materials.kept.offline'),
      location?.root_path ?? location?.display_path,
    ].filter(Boolean).join(' · ')
  }
}
