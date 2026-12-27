import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { expect, it } from 'vitest'
import { BlockIds, stripEmptyBlockIds } from '../blockIds'

// The server tells its own untouched blocks by hash and leaves out exactly these
// (`withoutEditorDefaults` in projectWorkDocs/documents.ts). If the editor starts
// adding anything else on save, that function has to learn it.
it('adds only known defaults to the blocks the server writes', () => {
  const list = (type: string, attrs: object, link: object) => ({ type, attrs, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [
    { type: 'text', marks: [{ type: 'link', attrs: { href: '/note', ...link } }], text: 'Note' }, { type: 'text', text: ': one line' }] }] }] })
  const heading = { type: 'heading', attrs: { blockId: 'h', level: 2 }, content: [{ type: 'text', text: 'Overview' }] }
  const editor = new Editor({
    extensions: [StarterKit.configure({ heading: { levels: [1, 2, 3] } }), BlockIds],
    content: { type: 'doc', content: [heading, list('bulletList', { blockId: 'b' }, {}), list('orderedList', { blockId: 'o' }, {})] },
  })
  try {
    const link = { target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: null }
    expect(stripEmptyBlockIds(editor.getJSON()).content).toEqual([heading, list('bulletList', { blockId: 'b' }, link), list('orderedList', { blockId: 'o', start: 1, type: null }, link)])
  } finally { editor.destroy() }
})
