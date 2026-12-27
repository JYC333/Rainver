import { noteAnchorId, noteAnchors, readerNodeText } from '@rainver/reader-document'
import { NOTE_BLOCK_REFERENCE_NODE, NOTE_POINTER_NODE, NOTE_QUERY_NODE, READING_EXCERPT_NODE } from '@rainver/protocol'
import type { JSONContent } from '@tiptap/core'
import type { InlineNoteBlock } from './types'

function containsReference(node: JSONContent): boolean {
  return node.type === NOTE_QUERY_NODE || node.type === NOTE_POINTER_NODE || node.type === NOTE_BLOCK_REFERENCE_NODE || node.type === READING_EXCERPT_NODE || (Array.isArray(node.content) && node.content.some(containsReference))
}

// Use the persisted document as received. Normalizing it through an editor can
// mint local IDs that the source Note has never saved.
export function inlineBlockChoices(doc: JSONContent | null): InlineNoteBlock[] {
  const blocks = doc?.content
  if (!Array.isArray(blocks)) return []
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  const choices: InlineNoteBlock[] = []
  for (const block of noteAnchors(doc) as Iterable<JSONContent>) {
    const id = noteAnchorId(block)
    if (typeof id !== 'string' || !id.trim() || id.length > 256) continue
    if (seen.has(id)) duplicates.add(id)
    seen.add(id)
    if (containsReference(block)) continue
    const label = readerNodeText(block).replace(/\s+/gu, ' ').trim().slice(0, 160)
    if (label) choices.push({ label, sourceBlockId: id })
  }
  return choices.filter(choice => !duplicates.has(choice.sourceBlockId))
}
