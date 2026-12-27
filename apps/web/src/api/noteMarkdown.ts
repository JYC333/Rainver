import type { NoteView } from '@rainver/protocol'
import { sessionEpoch } from '../lib/sessionResidue'
import { accountFetch, accountHeaders, ApiRequestError, BASE, get, post, streamRefusal } from './transport'

export type NoteMarkdownKey = { id: string; space_id: string }
export type NoteMarkdownSelection = { notes: NoteMarkdownKey[] } | { folder: NoteMarkdownKey } | { view: NoteView; space_id?: string }
export type ImportPreview = {
  new_notes: number
  changed_notes: number
  attachments: number
  notes: { path: string; title: string; attachments: number; status: 'new' | 'changed' | 'duplicate'; warnings: string[] }[]
  skipped: { path: string; reason: string }[]
  quota: { required: number; available: number }
  shared_folders: boolean
}
type ImportResult = { path: string; status: 'imported' | 'skipped' | 'failed'; note_id?: string; reason?: string; warnings?: string[] }
export type NoteImportRun = {
  upload_id: string
  space_id: string
  folder_id?: string | null
  state: 'receiving' | 'ready' | 'running' | 'finished'
  total: number
  processed: number
  results: ImportResult[]
  preview?: ImportPreview
  error?: string
}

const path = '/knowledge/notes/markdown'
export const noteMarkdownApi = {
  preview(spaceId: string, folderId: string | null, files: File[]) {
    const form = new FormData()
    form.append('folder_id', folderId ?? '')
    for (const file of files) form.append('file', file)
    return post<NoteImportRun>(path + '/preview', form, { spaceId })
  },
  import: (spaceId: string, upload_id: string, import_changed: boolean) =>
    post<NoteImportRun>(path + '/import', { upload_id, import_changed }, { spaceId }),
  status: (signal?: AbortSignal) => get<{ run: NoteImportRun | null }>('/me/notes/markdown/import', { signal, includeSpaceContext: false }),
  async export(selection: NoteMarkdownSelection) {
    const epoch = sessionEpoch()
    const response = await accountFetch(BASE + '/me/notes/markdown/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...accountHeaders() }, body: JSON.stringify(selection),
    })
    if (!response.ok) {
      const error = await response.clone().json().catch(() => null)
      const refusal = await streamRefusal(response, 'Could not export notes', epoch)
      if (typeof error?.error?.message === 'string') throw new ApiRequestError(error.error.message, response.status)
      throw refusal
    }
    const filename = /filename\*=UTF-8''([^;]+)/i.exec(response.headers.get('content-disposition') ?? '')?.[1]
    const notice = response.headers.get('x-note-export-warnings')
    return { filename: filename ? decodeURIComponent(filename) : 'rainver-notes.zip',
      blob: await response.blob(), warnings: notice ? decodeURIComponent(notice) : '' }
  },
}
