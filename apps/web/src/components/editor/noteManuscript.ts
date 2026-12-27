import katex from 'katex'
import { DOMSerializer, type Schema } from '@tiptap/pm/model'
import { NOTE_BLOCK_REFERENCE_NODE, NOTE_POINTER_NODE, NOTE_QUERY_NODE, READING_EXCERPT_NODE } from '@rainver/protocol'
import { safeAppPath, safeHttpUrl } from '../../lib/safeHttpUrl'
import type { Note } from '../../types/api'
import { noteMediaPath } from './NoteMedia'
import { normalizeNoteDocument } from './document'

type ManuscriptSource = Pick<Note, 'title' | 'content_json' | 'plain_text'>

export function manuscript(notes: ManuscriptSource[], schema: Schema, title: string, locale: string,
  labels: { reference: string; query: string; excerpt: string; contents: string; untitled: string }) {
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
    img { max-width: 100%; height: auto }
    figure { margin-inline: 0 }
    figcaption { font-size: .85em }
    table { border-collapse: collapse; max-width: 100%; }
    td, th { border: 1px solid #999; padding: .3em .55em }
    aside[data-note-callout] { padding: .65em; border-inline-start: 3px solid #777; background: #f5f5f5 }
    [data-note-attachment], [data-note-bookmark] { border: 1px solid #aaa; padding: .55em; margin-block: .6em }
    [data-note-bookmark] small { display: block }
    @media print { body { margin: 0; padding: 0; max-width: none; font-size: 11pt } }
  `
  doc.head.append(viewport, style)
  const heading = doc.createElement('h1')
  heading.textContent = title
  const formula = (latex: unknown, displayMode: boolean) => {
    const target = doc.createElement(displayMode ? 'div' : 'span')
    target.innerHTML = katex.renderToString(String(latex ?? ''), {
      output: 'mathml', displayMode, trust: false, throwOnError: false, maxExpand: 100, maxSize: 30,
    })
    return target
  }
  const absolute = (path: string | undefined) => path ? new URL(path, window.location.origin).href : null
  const base = DOMSerializer.fromSchema(schema)
  // Use authored blocks only. Live previews and query matches have separate readers.
  const serializer = new DOMSerializer({
    ...base.nodes,
    inlineMath: node => formula(node.attrs.latex, false),
    blockMath: node => formula(node.attrs.latex, true),
    image: node => {
      const href = absolute(noteMediaPath(node.attrs, true))
      const alt = String(node.attrs.alt ?? '')
      return href ? ['figure', ['img', { src: href, width: node.attrs.width, alt }], ...(alt ? [['figcaption', alt]] as const : [])]
        : ['p', alt]
    },
    noteAttachment: node => {
      const href = absolute(noteMediaPath(node.attrs, false))
      return href ? ['p', ['a', { href }, String(node.attrs.name)]] : ['p', String(node.attrs.name)]
    },
    [NOTE_POINTER_NODE]: () => ['i', labels.reference],
    [NOTE_BLOCK_REFERENCE_NODE]: () => ['p', ['i', labels.reference]],
    // The file goes to people whom nobody asked whether they may read the original.
    [READING_EXCERPT_NODE]: () => ['p', ['i', labels.excerpt]],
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
