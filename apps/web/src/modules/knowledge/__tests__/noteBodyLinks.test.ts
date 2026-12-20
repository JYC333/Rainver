import { expect, it } from 'vitest'
import { noteBodyLinks } from '../noteBodyLinks'

function text(value: string, href?: string) {
  return { type: 'text', text: value, marks: href ? [{ type: 'link', attrs: { href } }] : [] }
}

it('counts occurrences across nested blocks without double-counting formatting splits', () => {
  const path = '/spaces/team/knowledge/notes/idea'
  const second = text('pool', path)
  const paragraph = { type: 'paragraph', content: [
    text('Idea ', path), { ...second, marks: [...second.marks, { type: 'bold' }] },
    text(' and '), text('again', path),
  ] }
  expect(noteBodyLinks({ content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [paragraph] }] }] }, 'team'))
    .toEqual([{ href: path, text: 'Idea pool' }, { href: path, text: 'again' }])
})

it('counts live and pinned references once each without including generated or unsafe links', () => {
  const generated = [text('result', '/other')]
  const attrs = { noteId: 'source', sourceBlockId: 'my block', version: null }
  expect(noteBodyLinks({ content: [
    { type: 'noteBlockReference', attrs, content: generated },
    { type: 'noteBlockReference', attrs: { ...attrs, version: 4 } },
    { type: 'noteBlockReference', attrs: {} },
    { type: 'noteQuery', content: generated },
    { type: 'paragraph', content: [text('unsafe', 'javascript:void(0)'), text('web', 'https://example.org/')] },
  ] }, 'team').map(link => link.href)).toEqual([
    '/spaces/team/knowledge/notes/source#note-block-my%20block',
    '/spaces/team/knowledge/notes/source#note-version-4-block-my%20block',
    'https://example.org/',
  ])
})
