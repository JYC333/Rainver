import { afterEach, expect, it } from 'vitest'
import { noteDraftKey, readNoteDraft, writeNoteDraft, type NoteDraft } from './noteDraft'

const key = noteDraftKey('writer', 'space', 'note')!
afterEach(() => sessionStorage.clear())

it('recovers consecutive block edits and title changes without rewriting the other blocks or the pending save', () => {
  const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const blocks = Array.from({ length: 4000 }, (_, i) => paragraph('text '.repeat(15) + i))
  const edit = { baseVersion: 3, editId: 'first', title: 'First', document: { type: 'doc', content: blocks } }
  const draft: NoteDraft = { ...edit, pending: edit }
  expect(writeNoteDraft(key, draft)).toBe(true)
  const checkpoint = sessionStorage.getItem(key)
  let previous = draft
  for (const text of ['w', 'wr', 'wri']) {
    const content = [...blocks]
    content[2400] = paragraph(text)
    const next = { ...previous, editId: text, document: { type: 'doc', content } }
    expect(writeNoteDraft(key, next, previous)).toBe(true)
    previous = next
  }
  const renamed = { ...previous, editId: 'last', title: 'Renamed' }
  expect(writeNoteDraft(key, renamed, previous)).toBe(true)
  expect(sessionStorage.getItem(key)).toBe(checkpoint)
  expect(sessionStorage.getItem(key + ':changes')!.length).toBeLessThan(400)
  expect(readNoteDraft(key)).toEqual(renamed)
  expect(writeNoteDraft(key, null)).toBe(true)
  expect(sessionStorage.length).toBe(0)
})

it('reads old full drafts and checkpoints a new owner before it writes its own patches', () => {
  const draft = { baseVersion: 3, editId: 'legacy', title: 'Old', document: { type: 'doc', content: [] } }
  sessionStorage.setItem(key, JSON.stringify(draft))
  expect(readNoteDraft(key)).toEqual(draft)
  const updated = { ...draft, editId: 'updated', title: 'First update' }
  expect(writeNoteDraft(key, updated, draft)).toBe(true)
  const other = { ...draft, editId: 'other', title: 'Concurrent writer' }
  expect(writeNoteDraft(key, other)).toBe(true)
  const latest = { ...updated, editId: 'mine', title: 'Latest update' }
  expect(writeNoteDraft(key, latest, updated)).toBe(true)
  expect(readNoteDraft(key)).toEqual(latest)
})
