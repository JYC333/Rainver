import { getSchema } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { expect, it } from 'vitest'
import { NoteBlockReferenceNode } from '../NoteBlockReference'
import { NoteQueryNode } from '../NoteQuery'
import { ReadingExcerptNode } from '../ReadingExcerpt'
import { manuscript } from '../noteManuscript'

it('preserves a legacy plain-text chapter and exports only authored material alongside it', async () => {
  const schema = getSchema([StarterKit, NoteBlockReferenceNode, NoteQueryNode, ReadingExcerptNode])
  const labels = { contents: '目录', untitled: '无标题', reference: '引用块', query: '查询块', excerpt: '未包含的文档内容' }
  const chapter = '同名 <记录>'
  const file = manuscript([
    { title: chapter, plain_text: '第一段。\n\n第二段。', content_json: null },
    { title: chapter, plain_text: '', content_json: { type: 'doc', content: [
      { type: 'noteQuery', attrs: { keyword: 'personal filter' } },
      { type: 'noteBlockReference', attrs: { noteId: 'another-note', sourceBlockId: 'private-block' } },
      { type: 'readingExcerpt', attrs: { excerptId: 'private-excerpt' } },
      { type: 'paragraph', content: [
        { type: 'text', text: 'Evidence', marks: [{ type: 'link', attrs: { href: 'https://example.org/source' } }] },
        { type: 'text', text: 'Unlinked text', marks: [{ type: 'link', attrs: { href: 'file:///not-a-web-source' } }] },
      ] },
    ] } },
  ], schema, '书稿 <草稿>', 'zh-CN', labels)
  const html = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file)
  })
  const doc = new DOMParser().parseFromString(html, 'text/html')
  expect(doc.title).toBe('书稿 <草稿>')
  expect([...doc.querySelectorAll('nav a')].map(a => a.getAttribute('href'))).toEqual(['#chapter-1', '#chapter-2'])
  expect([...doc.querySelectorAll('#chapter-1 p')].map(p => p.textContent)).toEqual(['第一段。', '第二段。'])
  expect(doc.querySelector('#chapter-2')?.textContent).toContain('查询块引用块未包含的文档内容EvidenceUnlinked text')
  expect(doc.querySelector('#chapter-2 a')?.getAttribute('href')).toBe('https://example.org/source')
  expect(html).not.toMatch(/personal filter|private-block|private-excerpt|another-note|file:\/\//)
})
