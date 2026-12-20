import { notesCollectionsApi } from '../../../api/knowledge'
import type { NoteCollectionCreateBody, NoteCollectionUpdateBody } from '../../../types/api'
import { ApiRequestError, isAccountSwitch, type RequestOptions } from '../../../api/transport'

export type FolderIntent =
  | { kind: 'create'; folder: NoteCollectionCreateBody & { id: string } }
  | { kind: 'update'; id: string; changes: NoteCollectionUpdateBody }
  | { kind: 'delete'; id: string }
export type FolderJob = FolderIntent & {
  operation: string
  expected?: string
  after?: string
  attempted?: true
  placementsBeforeDelete?: Record<string, string[]>
  failure?: number
  backoff?: { attempts: number; retryAt: number }
}

export const folderId = (job: FolderIntent) => job.kind === 'create' ? job.folder.id : job.id
export const folderParent = (job: FolderIntent) => job.kind === 'create' ? job.folder.parent_id :
  job.kind === 'update' ? job.changes.parent_id : undefined

export function folderBlocked(id: string, queue: FolderJob[], collections: Record<string, unknown>[]) {
  const seen = new Set<string>()
  let current: unknown = id
  while (typeof current === 'string' && !seen.has(current)) {
    if (queue.some(job => folderId(job) === current)) return true
    seen.add(current)
    current = collections.find(folder => folder.id === current)?.parent_id
  }
  return false
}

export function folderFailure(error: unknown) {
  if (error instanceof ApiRequestError && !isAccountSwitch(error)) {
    if (error.status >= 500 || error.status === 408 || error.status === 429 ||
        error.code === 'idempotency_in_progress') return 'temporary'
    if ([403, 404, 409, 422].includes(error.status)) return error.status
  }
  if (error instanceof TypeError || error instanceof SyntaxError ||
      error instanceof DOMException && error.name === 'TimeoutError') return 'temporary'
  throw error
}

export function projectFolders(server: Record<string, unknown>[], queue: FolderJob[], space: string) {
  const folders = new Map(server.map(row => [row.id, row]))
  for (const job of queue) {
    if (job.kind === 'create') {
      if (!folders.has(job.folder.id)) folders.set(job.folder.id, { ...job.folder, space_id: space, project_id: null })
    } else if (job.kind === 'update') {
      const row = folders.get(job.id)
      if (row) folders.set(job.id, { ...row, ...job.changes })
    } else {
      const removed = folders.get(job.id)
      if (!removed) continue
      folders.delete(job.id)
      for (const [id, child] of folders) {
        if (child.parent_id === job.id) folders.set(id, { ...child, parent_id: removed.parent_id })
      }
    }
  }
  return [...folders.values()].filter(folder => !folder.parent_id || folders.has(folder.parent_id))
}

export async function sendFolderJob(job: FolderJob, options: RequestOptions) {
  const api = notesCollectionsApi.operations
  if (job.kind === 'create') return api.create(job.folder, job.operation, options)
  if (!job.expected) throw new Error('Folder baseline missing')
  if (job.kind === 'update') return api.update(job.id, job.changes, job.expected, job.operation, options)
  return api.delete(job.id, job.expected, job.operation, options)
}
