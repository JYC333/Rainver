import type { ReaderSearchPage, SearchableTextPage, ReadingExcerptList, ReadingNoteAnnotationPage, ReadingNoteDocument, ReadingNoteDocumentPage } from '@rainver/protocol'
import { readerWrite } from './reader'
import type { RequestOptions } from './transport'
import { get } from './transport'

const query = (values: Record<string, string | null | undefined>) =>
  new URLSearchParams(Object.entries(values).flatMap(([name, value]) => value ? [[name, value]] : [])).toString()
const excerpt = (id: string) => `/note-excerpts/${encodeURIComponent(id)}`

/** What a person marked, by document and one Space at a time, and the references to it in Notes. */
export const readingNotesApi = {
  documents: (cursor: string | null, options: RequestOptions = {}) =>
    get<ReadingNoteDocumentPage>(`/reader/reading-notes?${query({ cursor })}`, options),
  annotations: ({ document_type, document_id }: Pick<ReadingNoteDocument, 'document_type' | 'document_id'>, cursor: string | null, options: RequestOptions = {}) =>
    get<ReadingNoteAnnotationPage>(`/reader/reading-notes/annotations?${query({ document_type, document_id, cursor })}`, options),
  /** Words in what the person can read of annotations and Notes. */
  search: (q: string, projectId: string | null, cursor: string | null, options: RequestOptions) =>
    get<ReaderSearchPage>(`/reader/search?${query({ q, project_id: projectId, cursor })}`, options),
  /** Which PDFs the Library's search knows by their text; `ids` asks only about those. */
  searchableTexts: (of: { cursor?: string | null; ids?: readonly string[]; projectId?: string | null }, options: RequestOptions) =>
    get<SearchableTextPage>(`/reader/searchable-texts?${query({ cursor: of.cursor, ids: of.ids?.join(','), project_id: of.projectId })}`, options),
  /** The person's note of the document, made when there is none. */
  startNote: async (document: Pick<ReadingNoteDocument, 'document_type' | 'document_id'>, title: string, options: RequestOptions = {}) => {
    const { id, note_space_id } = await readerWrite('POST', `/documents/${document.document_type}/${encodeURIComponent(document.document_id)}/note`, { title }, options)
    return { id, space_id: note_space_id! }
  },
  /** Adds a reference to the note of the annotation's document and answers which note that is. `title` names a new one. */
  addToNote: async (annotationId: string, title: string, options: RequestOptions = {}) => {
    const { id, note_space_id } = await readerWrite('POST', `/annotations/${encodeURIComponent(annotationId)}/note`, { title }, options)
    return { id, space_id: note_space_id! }
  },
  /** What the references in a Note stand for, for this person. `spaceId` is the Note's. */
  excerpts: async (noteId: string, options: RequestOptions) =>
    (await get<ReadingExcerptList>(`/reader/notes/${encodeURIComponent(noteId)}/excerpts`, options)).items,
  share: (excerptId: string, shared: boolean, options: RequestOptions) => readerWrite('PUT', `${excerpt(excerptId)}/sharing`, { shared }, options),
  /** `text`: the words may go into the Note. `marked`: they stay a reference that is shown as text. */
  convert: async (excerptId: string, options: RequestOptions) => (await readerWrite('POST', `${excerpt(excerptId)}/convert`, {}, options)).converted!,
}
