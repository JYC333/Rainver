import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PdfAnchor } from '@rainver/protocol'
import { readerFilesApi } from './readerFiles'

const anchor: PdfAnchor = {
  format: 'pdf_anchor', schema_version: 1, target: 'page', quote: null, text_source: null,
  parts: [{ page_index: 2, page_label: '3', page_box: { view: [0, 0, 600, 800], rotate: 0, user_unit: 1 }, rects: [], text_range: null, near_offset: null }],
}
const receipt = { id: 'mark', space_id: 'space', document_type: 'file_version', document_id: 'version', annotation_id: 'mark', kind: 'annotation' }

/** Answers each request in turn and keeps what was asked. */
function answering(...answers: unknown[]) {
  const asked: { method: string; url: string; body: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    asked.push({ method: init.method ?? 'GET', url: String(url), body: init.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(JSON.stringify(answers.shift()), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
  return asked
}
afterEach(() => vi.unstubAllGlobals())

describe('annotations and places in a PDF', () => {
  it('writes one and reads it back whole', async () => {
    const asked = answering({ status: 'succeeded', data: receipt }, { id: 'mark', revision: 0 }, { status: 'succeeded', data: receipt }, { id: 'mark', revision: 1 })
    expect(await readerFilesApi.createAnnotation({ document_id: 'version', annotation_type: 'bookmark', anchor })).toMatchObject({ revision: 0 })
    expect(await readerFilesApi.updateAnnotation('mark', { expected_revision: 0, label: null })).toMatchObject({ revision: 1 })
    expect(asked).toMatchObject([
      { method: 'POST', url: expect.stringMatching(/\/reader\/annotations$/), body: { document_type: 'file_version', document_id: 'version', annotation_type: 'bookmark', anchor } },
      { method: 'GET', url: expect.stringMatching(/\/reader\/file-versions\/version\/annotations\/mark$/) },
      { method: 'PATCH', url: expect.stringMatching(/\/reader\/annotations\/mark$/), body: { expected_revision: 0, label: null } },
      { method: 'GET' },
    ])
  })

  it('asks for a range of pages, and says whether a report became the place', async () => {
    const asked = answering({ items: [] }, { items: [] }, { status: 'succeeded', data: { ...receipt, id: 'version', annotation_id: null, kind: 'position', accepted: false } })
    await readerFilesApi.annotations('version')
    await readerFilesApi.annotations('version', { pages: { from: 2, to: 5 }, limit: 50, cursor: 'next' })
    expect(await readerFilesApi.savePosition('version', { current: { page_index: 0, x: 0, y: 0, progress: 0 }, client_at: '2026-01-01T00:00:00Z' })).toBe(false)
    expect(asked.map((each) => each.url.replace(/^.*\/reader/, ''))).toEqual([
      '/file-versions/version/annotations', '/file-versions/version/annotations?pages=2-5&limit=50&cursor=next', '/file-versions/version/position',
    ])
  })
})
