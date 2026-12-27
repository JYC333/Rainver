import { isNoteListItem, noteAnchorId, noteChildren, type NoteNode } from "@rainver/reader-document";
import { isDeepStrictEqual as equal } from "node:util";

/**
 * Three-way merge inside a list with unchanged topology. Different text
 * replacements to the same leaf, or simultaneous structural moves, use the
 * existing review flow. The surrounding Yjs map still owns the top-level slot.
 */
export function mergeNoteListSlot(base: NoteNode, local: NoteNode, remote: NoteNode): NoteNode | null {
  if (!["orderedList", "bulletList", "taskList"].includes(String(base.type))) return null;

  function merge(a: NoteNode, b: NoteNode, c: NoteNode): NoteNode | null {
    if (a.type !== b.type || a.type !== c.type) return null;
    if (isNoteListItem(a.type) && (!noteAnchorId(a) || noteAnchorId(a) !== noteAnchorId(b) || noteAnchorId(a) !== noteAnchorId(c)))
      return null;
    if (equal(b, c) || equal(a, c)) return b;
    if (equal(a, b)) return c;
    if (a.type === "paragraph" || a.type === "text") return null;
    const { content: _baseBody, ...baseFields } = a;
    const { content: _localBody, ...localFields } = b;
    const { content: _remoteBody, ...remoteFields } = c;
    const fields = equal(baseFields, localFields) ? remoteFields
      : equal(baseFields, remoteFields) || equal(localFields, remoteFields) ? localFields : null;
    const before = noteChildren(a), left = noteChildren(b), right = noteChildren(c);
    if (!fields || before.length !== left.length || before.length !== right.length) return null;
    const content = [];
    for (const [i, child] of before.entries()) {
      const next = merge(child, left[i]!, right[i]!);
      if (!next) return null;
      content.push(next);
    }
    return { ...fields, ...(Array.isArray(a.content) || content.length ? { content } : {}) };
  }

  return merge(base, local, remote);
}
