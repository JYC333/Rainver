import type { MyNotesPlace, NoteMetadata, NoteMetadataChange, NoteType, NoteView, StoredNoteProperty } from '@rainver/protocol'
import { del, get, post, request } from './transport'

export interface NoteViewRow {
  id: string
  space_id: string
  space_name: string
  title: string
  excerpt?: string
  tags: string[]
  updated_at: string
  type_id: string | null
  type_name: string | null
  type_name_zh: string | null
  values: Record<string, StoredNoteProperty>
  can_edit: boolean
}
export interface NoteTodoRow {
  id: string
  space_id: string
  title: string
  space_name: string
  block_id: string
  label: string
  checked: boolean | null
  converted: boolean
  task_status: string | null
  task_id: string | null
  task_space_id: string | null
  due_on: string | null
  can_edit: boolean
}
type Page<T> = { items: T[]; next_offset: number | null }
type TypeInput = Omit<NoteType, 'id' | 'space_id' | 'builtin' | 'revision'> & { expected_revision?: number; confirm_private?: boolean }
const person = { includeSpaceContext: false }
const metadataPath = (id: string) => '/knowledge/notes/' + encodeURIComponent(id) + '/metadata'
const typesPath = '/knowledge/note-types'
const search = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(Object.entries(params).flatMap(([key, value]) => value === undefined || value === '' ? [] : [[key, String(value)]]))

export const noteMetadataApi = {
  types: (spaceId: string, signal?: AbortSignal) => get<{ items: NoteType[]; can_manage: boolean }>(typesPath, { spaceId, signal }),
  saveType: (spaceId: string, body: TypeInput, id?: string) => id
    ? request<NoteType>('PUT', typesPath + '/' + encodeURIComponent(id), body, { spaceId })
    : post<NoteType>(typesPath, body, { spaceId }),
  copyType: (spaceId: string, id: string, targetSpaceId: string) =>
    post<NoteType>(typesPath + '/' + encodeURIComponent(id) + '/copy', { space_id: targetSpaceId }, { spaceId }),
  get: (spaceId: string, id: string, signal?: AbortSignal) => get<NoteMetadata>(metadataPath(id), { spaceId, signal }),
  change: (spaceId: string, id: string, body: NoteMetadataChange) => request<NoteMetadata>('PATCH', metadataPath(id), body, { spaceId }),
  history: (spaceId: string, id: string) => get<{ revision: number; created_at: string; type_id: string | null; type_changed: boolean; tags_changed: boolean; changed_properties: string[] }[]>(metadataPath(id) + '/history', { spaceId }),
  view: (spaceId: string | undefined, definition: NoteView, offset: number, signal?: AbortSignal, limit?: number) =>
    get<Page<NoteViewRow>>('/me/note-views/rows?' + search({ space_id: spaceId, offset, limit, ...definition }), { ...person, signal }),
  tags: (spaceId?: string, q?: string, signal?: AbortSignal) =>
    get<string[]>('/me/note-tags?' + search({ space_id: spaceId, q }), { ...person, signal }),
  tagPage: (spaceId?: string, after?: string, signal?: AbortSignal, within?: MyNotesPlace) =>
    get<{ items: string[]; next_tag: string | null }>('/me/note-tags?' + search({ space_id: spaceId, page: 'true', after, ...within }), { ...person, signal }),
  renameTag: (spaceId: string, from: string, to: string, afterId?: string) =>
    post<{ changed: number; skipped: number; next_id: string | null }>('/knowledge/note-tags/rename', { from, to, after_id: afterId }, { spaceId }),
  todos: (spaceId: string | undefined, filters: { today: string; status: string; due: string; note_id?: string; within?: MyNotesPlace }, offset: number, signal?: AbortSignal, limit?: number) =>
    { const { within, ...rest } = filters; return get<Page<NoteTodoRow>>('/me/note-todos?' + search({ space_id: spaceId, offset, limit, ...rest, ...within }), { ...person, signal }) },
  views: (signal?: AbortSignal) => get<{ name: string; definition: NoteView }[]>('/me/note-views', { ...person, signal }),
  saveView: (name: string, definition: NoteView) => request('PUT', '/me/note-views', { name, definition }, person),
  deleteView: (name: string) => del('/me/note-views?' + search({ name }), person),
}
