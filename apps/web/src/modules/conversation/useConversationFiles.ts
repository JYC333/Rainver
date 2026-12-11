import { useEffect, useMemo, useRef, useState } from 'react'
import { conversationInputApi, projectFoldersApi, type RequestOptions } from '../../api/client'
import { useAppTranslation } from '../../i18n'
import { mergeAbortSignals } from '../../lib/mergeAbortSignals'
import { errMsg } from '../../lib/utils'
import type { ConversationInputFileSource } from './ConversationInputComposer'
import { useConversationScope } from './ConversationScope'

export interface FileCandidate {
  projectFolderId: string
  workspaceLocationId: string
  source: string
  path: string
  name: string
  size: number
}

interface DirectoryPage {
  source: ConversationInputFileSource
  path: string
  offset: number
}

export interface FileNavigation {
  label: string
  detail: string
  go: () => void
}

interface DirectoryLink {
  label: string
  page: DirectoryPage
}

async function readDirectoryPage(projectId: string, { source, path, offset }: DirectoryPage, options: RequestOptions, nextLabel: string) {
  const node = await projectFoldersApi.tree(projectId, source.projectFolderId, path, offset, options)
  if (options.signal?.aborted) return
  let locationId = source.workspaceLocationId
  if (!locationId) {
    const locations = await projectFoldersApi.locations(projectId, source.projectFolderId, options)
    locationId = (locations.find(item => item.status === 'active' && item.execution_ready !== false)
      ?? locations.find(item => item.status === 'active'))?.id
  }
  if (!locationId) return
  const resolved = { ...source, workspaceLocationId: locationId }
  const files: FileCandidate[] = []
  const links: DirectoryLink[] = []
  for (const child of node.children ?? []) {
    if (child.type === 'dir') {
      links.push({ label: child.name + '/', page: { source: resolved, path: child.path, offset: 0 } })
    } else {
      files.push({
        projectFolderId: source.projectFolderId,
        workspaceLocationId: locationId,
        source: source.label,
        path: child.path,
        name: child.name,
        size: child.size ?? 0,
      })
    }
  }
  if (node.next_offset !== undefined && node.next_offset > offset) {
    links.push({ label: nextLabel, page: { source: resolved, path, offset: node.next_offset } })
  }
  return { files, links }
}

export function useConversationFiles(projectId: string | null | undefined, sessionId: string | null | undefined,
  sources: ConversationInputFileSource[], query: string | null, resetToken: number, sessionLimit: number) {
  const scope = useConversationScope()
  const { t } = useAppTranslation()
  const sourcesRef = useRef(sources)
  sourcesRef.current = sources
  const sourcesKey = JSON.stringify(sources.map(s => [s.projectFolderId, s.workspaceLocationId, s.label]))
  const open = query !== null
  // A reopened picker gets fresh history even when it returns to the same source.
  const context = useMemo(() => ({ projectId, sessionId, scope, sourcesKey, open, resetToken }), [projectId, sessionId, scope, sourcesKey, open, resetToken])
  const [history, setHistory] = useState<{ context: typeof context; pages: DirectoryPage[] }>({ context, pages: [] })
  if (history.context !== context) setHistory({ context, pages: [] })
  const page = history.context === context ? history.pages.at(-1) : undefined
  const search = sessionId ? query : null
  const request = useMemo(() => ({ page, search }), [context, page, search])
  const [result, setResult] = useState<{
    request: typeof request
    files: FileCandidate[]
    links: DirectoryLink[]
    error?: string
  }>()
  useEffect(() => {
    if (!open || !projectId) return
    const controller = new AbortController()
    const signal = mergeAbortSignals(scope.signal, controller.signal)!
    const options = { ...scope, signal }
    async function load(project: string) {
      if (sessionId) {
        const response = await conversationInputApi.searchFiles(sessionId, request.search ?? '', controller.signal, scope)
        if (!signal.aborted) setResult({ request, links: [], files: response.items.map(item => ({
          projectFolderId: item.project_folder_id, workspaceLocationId: item.workspace_location_id,
          source: item.source, path: item.relative_path, name: item.display_name, size: item.size_bytes,
        })) })
        return
      }
      const pages = request.page ? [request.page] : sourcesRef.current.map(source => ({ source, path: '.', offset: 0 }))
      const listings = await Promise.all(pages.map(target => readDirectoryPage(project, target, options, t('core_ui.pagination.next'))))
      if (!signal.aborted) setResult({
        request,
        files: listings.flatMap(item => item?.files ?? []),
        links: listings.flatMap(item => item?.links ?? []),
        error: listings.some(item => !item) ? t('conversation_ui.input.locations_unavailable') : undefined,
      })
    }
    void load(projectId).catch(error => {
      if (!signal.aborted) setResult({ request, files: [], links: [], error: t('conversation_ui.input.files_unavailable', { error: errMsg(error) }) })
    })
    return () => controller.abort()
  }, [request, open, projectId, sessionId, scope, t])

  const current = result?.request === request ? result : undefined
  const navigation: FileNavigation[] = (current?.links ?? []).map(link => ({
    label: link.label, detail: link.page.source.label + ' · ' + link.page.path,
    go: () => setHistory({ context, pages: [...history.pages, link.page] }),
  }))
  if (page) navigation.unshift({ label: t(page.offset ? 'core_ui.pagination.previous' : 'conversation_ui.input.parent_directory'), detail: page.source.label + ' · ' + page.path,
    go: () => setHistory({ context, pages: history.pages.slice(0, -1) }) })
  const filter = query?.trim().toLowerCase() ?? ''
  const files = (current?.files ?? []).filter(file => file.path.toLowerCase().includes(filter) || file.name.toLowerCase().includes(filter))
  return { files: sessionId ? files.slice(0, sessionLimit) : files, navigation, loading: open && !!projectId && !current, error: current?.error }
}
