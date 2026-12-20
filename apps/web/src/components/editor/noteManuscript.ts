import { DOMSerializer, type Schema } from '@tiptap/pm/model'
import { NOTE_BLOCK_REFERENCE_NODE, NOTE_POINTER_NODE, NOTE_QUERY_NODE } from '@rainver/protocol'
import { safeAppPath, safeHttpUrl } from '../../lib/safeHttpUrl'
import type { Note } from '../../types/api'
import { normalizeNoteDocument } from './document'

type ManuscriptSource = Pick<Note, 'title' | 'content_json' | 'plain_text'>

export function manuscript(notes: ManuscriptSource[], schema: Schema, title: string, locale: string,
  labels: { reference: string; query: string; contents: string; untitled: string }) {
  const doc = document.implementation.createHTMLDocument(title)
  doc.documentElement.lang = locale
  const charset = doc.createElement('meta')
  charset.setAttribute('charset', 'utf-8')
  doc.head.prepend(charset)
  const viewport = doc.createElement('meta')
  viewport.name = 'viewport'
  viewport.content = 'width=device-width, initial-scale=1'
  const style = doc.createElement('style')
  style.textContent = `
    body { max-width: 68ch; margin: 3em auto; padding: 0 1.25em; font: 1.1em/1.7 "STIX Two Text", Georgia, serif; overflow-wrap: anywhere }
    h1, h2, h3 { line-height: 1.3; break-after: avoid }
    section + section { margin-top: 4em }
    @media print { section { break-before: page } }
    blockquote { margin-inline: 0; padding-inline-start: 1em; border-inline-start: 2px solid #aaa }
    pre { white-space: pre-wrap }
    @media print { body { margin: 0; padding: 0; max-width: none; font-size: 11pt } }
  `
  doc.head.append(viewport, style)
  const heading = doc.createElement('h1')
  heading.textContent = title
  const base = DOMSerializer.fromSchema(schema)
  // Use authored blocks only. Live previews and query matches have separate readers.
  const serializer = new DOMSerializer({
    ...base.nodes,
    [NOTE_POINTER_NODE]: () => ['i', labels.reference],
    [NOTE_BLOCK_REFERENCE_NODE]: () => ['p', ['i', labels.reference]],
    [NOTE_QUERY_NODE]: () => ['p', ['i', labels.query]],
  }, {
    ...base.marks,
    link: mark => {
      const raw = mark.attrs.href
      const path = safeAppPath(raw)
      const href = safeHttpUrl(raw) ?? (path && new URL(path, window.location.origin).href)
      return href ? ['a', { href, rel: 'noreferrer' }, 0] : ['span', 0]
    },
  })
  doc.body.append(heading)
  const list = doc.createElement('ol')
  if (notes.length > 1) {
    const nav = doc.createElement('nav')
    const label = doc.createElement('h2')
    label.textContent = labels.contents
    nav.append(label, list)
    doc.body.append(nav)
  }
  for (const [index, note] of notes.entries()) {
    const body = schema.nodeFromJSON(normalizeNoteDocument(note))
    const fragment = serializer.serializeFragment(body.content, { document: doc })
    if (notes.length === 1) { doc.body.append(fragment); continue }
    const chapter = doc.createElement('section')
    chapter.id = 'chapter-' + (index + 1)
    const name = doc.createElement('h2')
    name.textContent = note.title.trim() || labels.untitled
    const link = doc.createElement('a')
    link.setAttribute('href', '#' + chapter.id)
    link.textContent = name.textContent
    const item = doc.createElement('li')
    item.append(link)
    list.append(item)
    chapter.append(name, fragment)
    doc.body.append(chapter)
  }
  return new Blob(['<!doctype html>\n', doc.documentElement.outerHTML], { type: 'text/html;charset=utf-8' })
}
