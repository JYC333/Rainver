import type {
  ReaderFileAnnotationCreate, ReaderFileAnnotationDetail, ReaderFileAnnotationPage, ReaderFilePosition, ReaderFilePositionWrite, ReaderWriteReceipt,
} from '@rainver/protocol'
import type { RequestOptions } from './transport'
import { get } from './transport'
import { readerWrite } from './reader'

/**
 * What people keep for one version of a PDF (`file_version_id` on its description): marks on its pages and how far each
 * has read. Comments, threads and removal are those of every annotation (`readerApi`), sharing is `contentAccessApi`,
 * and the note is the document note of `file_version`. A refusal names itself in `error.metadata.code`.
 */
const ofVersion = (versionId: string, path: string) => `/reader/file-versions/${encodeURIComponent(versionId)}/${path}`

export interface ReaderFileAnnotationQuery {
  /** From one page to another, counted from 1; what reaches in from the page before is included. */
  pages?: { from: number; to: number }
  limit?: number
  /** `next_cursor` of the page before, for the same `pages`. */
  cursor?: string
}

const annotation = (versionId: string, annotationId: string, options: RequestOptions = {}) =>
  get<ReaderFileAnnotationDetail>(ofVersion(versionId, `annotations/${encodeURIComponent(annotationId)}`), options)
const written = (receipt: ReaderWriteReceipt) => annotation(receipt.document_id!, receipt.id, { spaceId: receipt.space_id })

export const readerFilesApi = {
  annotations: (versionId: string, { pages, limit, cursor }: ReaderFileAnnotationQuery = {}, options: RequestOptions = {}) => {
    const query = new URLSearchParams({
      ...(pages ? { pages: `${pages.from}-${pages.to}` } : {}), ...(limit ? { limit: String(limit) } : {}), ...(cursor ? { cursor } : {}),
    })
    return get<ReaderFileAnnotationPage>(ofVersion(versionId, `annotations${query.size ? `?${query}` : ''}`), options)
  },
  annotation,
  /** Private at first. A bookmark on a page that has one of this person is that one. */
  createAnnotation: async (body: Omit<ReaderFileAnnotationCreate, 'document_type'>) =>
    written(await readerWrite('POST', '/annotations', { document_type: 'file_version', ...body })),
  /** `expected_revision` is the one the change was made on; 409 `annotation_changed` when it is no longer that. */
  updateAnnotation: async (annotationId: string, body: { expected_revision: number; color?: ReaderFileAnnotationCreate['color']; label?: string | null; status?: 'active' }) =>
    written(await readerWrite('PATCH', `/annotations/${encodeURIComponent(annotationId)}`, body)),
  position: (versionId: string, options: RequestOptions = {}) => get<ReaderFilePosition>(ofVersion(versionId, 'position'), options),
  /** Whether the report became the current place; a later one from elsewhere is kept. */
  savePosition: async (versionId: string, body: ReaderFilePositionWrite, options: RequestOptions = {}): Promise<boolean> =>
    (await readerWrite('PUT', `/file-versions/${encodeURIComponent(versionId)}/position`, body, options)).accepted === true,
}
