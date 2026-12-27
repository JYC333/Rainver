import { isNoteListItem, noteAnchorId, noteAnchors, noteChildren } from "@rainver/reader-document";
import { randomUUID } from "node:crypto";
import { objectValue } from "../routeUtils/common.js";
import { pmBlockText } from "./noteDocument.js";

type PmNode = Record<string, unknown>;

/**
 * Stable identity for a top-level block of a note.
 *
 * Capture needs to be able to say "this paragraph is the one I wrote" after the
 * user has edited around it, which a block *index* cannot do — inserting a line
 * above shifts every index below it. The id travels in the ProseMirror node's
 * own `attrs`, so it survives in `content_json`, in every revision, and through
 * the editor round-trip.
 *
 * List items also have addresses. Capture and relocation still use top-level blocks.
 */
export const BLOCK_ID_ATTR = "blockId";

/**
 * Stamp an id on every top-level block that has none, leaving existing ids
 * untouched.
 *
 * A note without ids still loads. Blocks acquire ids the next time the note
 * is written. Do not rewrite `note_revisions` to backfill them. A revision
 * restored by rollback arrives without ids and is stamped by the write that
 * restores it.
 */
export function withBlockIds(doc: unknown): PmNode {
  const source = objectValue(doc);
  function stamp(node: PmNode, addressable: boolean): PmNode {
    const next = addressable && !noteAnchorId(node)
      ? { ...node, attrs: { ...objectValue(node.attrs), [BLOCK_ID_ATTR]: randomUUID() } }
      : node;
    if (!Array.isArray(next.content)) return next;
    const content = next.content.map((child) => {
      const value = objectValue(child);
      return stamp(value, node === source || isNoteListItem(value.type));
    });
    return content.some((child, i) => child !== (next.content as unknown[])[i]) ? { ...next, content } : next;
  }
  return stamp(source, false);
}

/** The ids of a document's top-level blocks, in order; `null` where absent. */
export function blockIds(doc: unknown): (string | null)[] {
  const source = objectValue(doc);
  const blocks = Array.isArray(source.content) ? source.content : [];
  return blocks.map((block) => {
    const value = objectValue(objectValue(block).attrs)[BLOCK_ID_ATTR];
    return typeof value === "string" && value ? value : null;
  });
}

/**
 * The ids a write introduced — the blocks in `next` that `previous` did not
 * have.
 *
 * This is how a capture learns which block it became. Computing it by diffing
 * ids rather than by trusting the op's position keeps it correct when several
 * ops run in one write, and when the append is not the last thing applied.
 */
export function addedBlockIds(previous: unknown, next: unknown): string[] {
  const before = new Set(blockIds(previous).filter((id): id is string => id !== null));
  return blockIds(next).filter((id): id is string => id !== null && !before.has(id));
}

interface NoteBlock {
  id: string | null;
  type: string;
  text: string;
}

/** Top-level blocks with their identity and current text, in document order. */
export function noteBlocks(doc: unknown): NoteBlock[] {
  const source = objectValue(doc);
  const blocks = Array.isArray(source.content) ? source.content : [];
  return blocks.map((block) => {
    const node = objectValue(block);
    const value = objectValue(node.attrs)[BLOCK_ID_ATTR];
    return {
      id: typeof value === "string" && value ? value : null,
      type: String(node.type ?? ""),
      text: pmBlockText(block),
    };
  });
}

/** Each address and the top-level block whose text contains it. */
export function addressableNoteBlocks(doc: unknown): (NoteBlock & { top: boolean })[] {
  const blocks = noteChildren(objectValue(doc));
  return blocks.flatMap(block => [...noteAnchors({ content: [block] })].map((node, index) => ({
    id: noteAnchorId(node),
    type: String(node.type ?? ""),
    text: pmBlockText(isNoteListItem(node.type) ? noteChildren(node)[0] : node),
    top: index === 0,
  })));
}

/**
 * Remove the named blocks, keeping everything else byte-identical.
 *
 * A document may not end up empty — ProseMirror rejects a doc with no content
 * — so removing the last block leaves an empty paragraph behind, which is what
 * the editor would show anyway.
 */
export function removeBlocks(doc: unknown, ids: readonly string[]): PmNode {
  const source = objectValue(doc);
  const drop = new Set(ids);
  const blocks = Array.isArray(source.content) ? source.content : [];
  const kept = blocks.filter((block) => {
    const value = objectValue(objectValue(block).attrs)[BLOCK_ID_ATTR];
    return !(typeof value === "string" && drop.has(value));
  });
  return { ...source, type: "doc", content: kept.length ? kept : [{ type: "paragraph" }] };
}
