import { NOTE_POINTER_NODE, NotePointerSchema, NOTE_BLOCK_REFERENCE_NODE, NoteBlockReferenceSchema, NOTE_QUERY_NODE, NoteQueryDefinitionSchema, READING_EXCERPT_NODE, ReadingExcerptRefSchema } from "@rainver/protocol";
import { objectValue } from "../routeUtils/common.js";
import { hasNoteTaskLink, noteAnchorId, noteAnchors, isNoteListItem } from "@rainver/reader-document";
import { BLOCK_ID_ATTR } from "./noteBlockIds.js";

/**
 * Keep only the declared attributes of Notes atoms. Every Note body passes here
 * on its way in, so what a `readingExcerpt` stands for (`reader_note_excerpts`)
 * is in no body, plain text, index or model context: whoever delivers one
 * delivers an id, and only the Reader's own read tells a person the quote.
 */
export function stripNoteAtomPayloads(doc: Record<string, unknown>): Record<string, unknown> {
  if (doc.type === NOTE_POINTER_NODE) {
    const parsed = NotePointerSchema.safeParse(doc.attrs);
    return { type: NOTE_POINTER_NODE, attrs: parsed.success ? parsed.data : {} };
  }
  if (doc.type === NOTE_BLOCK_REFERENCE_NODE || doc.type === NOTE_QUERY_NODE || doc.type === READING_EXCERPT_NODE) {
    const attrs = objectValue(doc.attrs);
    const definition = (doc.type === NOTE_QUERY_NODE ? NoteQueryDefinitionSchema
      : doc.type === READING_EXCERPT_NODE ? ReadingExcerptRefSchema : NoteBlockReferenceSchema).safeParse(attrs);
    return {
      type: doc.type,
      attrs: {
        ...(definition.success ? definition.data : {}),
        ...(typeof attrs[BLOCK_ID_ATTR] === "string" ? { [BLOCK_ID_ATTR]: attrs[BLOCK_ID_ATTR] } : {}),
      },
    };
  }
  if (hasNoteTaskLink(doc)) {
    const { checked: _checked, dueOn: _dueOn, ...attrs } = objectValue(doc.attrs);
    doc = { ...doc, attrs };
  }
  if (!Array.isArray(doc.content)) return doc;
  return { ...doc, content: doc.content.map(node => stripNoteAtomPayloads(objectValue(node))) };
}

export function containsReference(value: unknown): boolean {
  const node = objectValue(value);
  return node.type === NOTE_POINTER_NODE || node.type === NOTE_BLOCK_REFERENCE_NODE || node.type === READING_EXCERPT_NODE
    || (Array.isArray(node.content) && node.content.some(containsReference));
}

export function referencedBlock(doc: unknown, id: string): Record<string, unknown> | null {
  const matches = [...noteAnchors(doc)].filter(node => noteAnchorId(node) === id);
  if (matches.length !== 1 || containsReference(matches[0])) return null;
  const node = matches[0]!;
  if (!isNoteListItem(node.type)) return node;
  // ProseMirror represents a standalone item inside a list.
  return { type: node.type === "taskItem" ? "taskList" : "bulletList", content: [node] };
}

/** The references to annotations that a Note body names. */
export function readingExcerptIds(doc: unknown): Set<string> {
  const ids = new Set<string>();
  const visit = (value: unknown): void => {
    const node = objectValue(value), ref = node.type === READING_EXCERPT_NODE ? ReadingExcerptRefSchema.safeParse(node.attrs) : null;
    if (ref?.success) ids.add(ref.data.excerptId);
    if (Array.isArray(node.content)) node.content.forEach(visit);
  };
  visit(doc);
  return ids;
}

/** The document with the reference as its last block, before a last empty paragraph, so that writing goes on below it. */
export function withReadingExcerpt(doc: unknown, excerptId: string): Record<string, unknown> {
  const body = objectValue(doc), blocks = Array.isArray(body.content) ? body.content : [];
  const last = objectValue(blocks.at(-1)), open = last.type === "paragraph" && !(Array.isArray(last.content) && last.content.length);
  return { ...body, type: "doc", content: [
    ...(open ? blocks.slice(0, -1) : blocks), { type: READING_EXCERPT_NODE, attrs: { excerptId } }, open ? last : { type: "paragraph" }] };
}
