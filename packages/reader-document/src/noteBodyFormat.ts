import { isNoteListItem, noteAnchorId, noteChildren, type NoteNode } from "./noteAnchors.js";

export const NOTE_BODY_SCHEMA_VERSION = 2;
const legacy = new Set([
  "doc", "paragraph", "heading", "blockquote", "codeBlock", "bulletList", "orderedList",
  "listItem", "horizontalRule", "hardBreak", "text", "notePointer", "noteBlockReference",
  "noteQuery", "readingExcerpt",
]);

export function noteBodyUsesNewSchema(doc: NoteNode): boolean {
  return (typeof doc.type === "string" && !legacy.has(doc.type))
    || (isNoteListItem(doc.type) && noteAnchorId(doc) !== null)
    || noteChildren(doc).some(noteBodyUsesNewSchema);
}
