import { NOTE_POINTER_NODE, NotePointerSchema, NOTE_BLOCK_REFERENCE_NODE, NoteBlockReferenceSchema, NOTE_QUERY_NODE, NoteQueryDefinitionSchema } from "@rainver/protocol";
import { objectValue } from "../routeUtils/common.js";
import { BLOCK_ID_ATTR, blockIds } from "./noteBlockIds.js";

/** Keep only the declared attributes of Notes atoms. */
export function stripNoteAtomPayloads(doc: Record<string, unknown>): Record<string, unknown> {
  if (doc.type === NOTE_POINTER_NODE) {
    const parsed = NotePointerSchema.safeParse(doc.attrs);
    return { type: NOTE_POINTER_NODE, attrs: parsed.success ? parsed.data : {} };
  }
  if (doc.type === NOTE_BLOCK_REFERENCE_NODE || doc.type === NOTE_QUERY_NODE) {
    const attrs = objectValue(doc.attrs);
    const definition = doc.type === NOTE_QUERY_NODE
      ? NoteQueryDefinitionSchema.safeParse(attrs)
      : NoteBlockReferenceSchema.safeParse(attrs);
    return {
      type: doc.type,
      attrs: {
        ...(definition.success ? definition.data : {}),
        ...(typeof attrs[BLOCK_ID_ATTR] === "string" ? { [BLOCK_ID_ATTR]: attrs[BLOCK_ID_ATTR] } : {}),
      },
    };
  }
  if (!Array.isArray(doc.content)) return doc;
  return { ...doc, content: doc.content.map(node => stripNoteAtomPayloads(objectValue(node))) };
}

export function containsReference(value: unknown): boolean {
  const node = objectValue(value);
  return node.type === NOTE_POINTER_NODE || node.type === NOTE_BLOCK_REFERENCE_NODE
    || (Array.isArray(node.content) && node.content.some(containsReference));
}

export function referencedBlock(doc: unknown, id: string): Record<string, unknown> | null {
  const ids = blockIds(doc);
  const index = ids.indexOf(id);
  if (index < 0 || index !== ids.lastIndexOf(id)) return null;
  const block = objectValue(doc).content as unknown[];
  const node = objectValue(block[index]);
  // References are single-hop. Even a reference nested inside a list or quote
  // never triggers another source lookup.
  return containsReference(node) ? null : node;
}
