import { NOTE_BLOCK_REFERENCE_NODE, NOTE_QUERY_NODE, NoteBlockReferenceSchema } from '@rainver/protocol'
import type { JSONContent } from '@tiptap/core'
import { noteBlockHash } from '../../components/editor/noteBlockReferenceLinks'
import { spacePath } from '../../core/spacePath'
import { safeAppPath, safeHttpUrl } from '../../lib/safeHttpUrl'

export type BodyLink = { href: string; text: string; blockNoteId?: string }

// Count authored occurrences, never the contents of a preview or a live query.
// Bold and other marks can split one link into several adjacent text nodes.
export function noteBodyLinks(document: JSONContent, spaceId: string | null) {
  const links: BodyLink[] = []
  function visit(node: JSONContent) {
    if (node.type === NOTE_QUERY_NODE) return
    if (node.type === NOTE_BLOCK_REFERENCE_NODE) {
      const pointer = NoteBlockReferenceSchema.safeParse(node.attrs)
      if (spaceId && pointer.success) {
        const { noteId, sourceBlockId, version } = pointer.data
        const path = '/knowledge/notes/' + encodeURIComponent(noteId) + noteBlockHash(sourceBlockId, version)
        links.push({ href: spacePath(spaceId, path), text: '', blockNoteId: noteId })
      }
      return
    }
    if (!Array.isArray(node.content)) return
    let previous: BodyLink | undefined
    for (const child of node.content) {
      if (!child) continue
      const raw = Array.isArray(child.marks) && child.marks.find(mark => mark?.type === 'link')?.attrs?.href
      const href = typeof raw === 'string' && (safeAppPath(raw) ?? safeHttpUrl(raw))
      if (href && child.type === 'text') {
        if (previous?.href === href) previous.text += child.text ?? ''
        else {
          previous = { href, text: child.text ?? '' }
          links.push(previous)
        }
      } else {
        previous = undefined
        if (child.type !== 'text') visit(child)
      }
    }
  }
  visit(document)
  return links
}
