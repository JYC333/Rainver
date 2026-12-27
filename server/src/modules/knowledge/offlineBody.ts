import { mergeNoteListSlot } from "./noteListMerge.js";
import { noteBodyUsesNewSchema, NOTE_BODY_SCHEMA_VERSION, withLegacyNoteItemIds } from "@rainver/reader-document";
import * as Y from "yjs";
import { isDeepStrictEqual as equal } from "node:util";
import type { OfflineChange } from "@rainver/protocol";
import { blockIds } from "./noteBlockIds.js";
import { validateBody, invalid, NoteBodyError } from "./noteBodyValidation.js";
export { validateBody, checkPayload } from "./noteBodyValidation.js";

type Json = Record<string, unknown>;
function load(state: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc;
}
function slots(doc: Y.Doc) {
  return doc.getMap<Json>("blocks");
}
function blocks(doc: Y.Doc) {
  return Array.from({ length: slots(doc).size }, (_, i) => slots(doc).get(String(i))!);
}
export function initialState(body: Json) {
  const doc = new Y.Doc();
  if (Array.isArray(body.content)) body.content.forEach((b, i) => slots(doc).set(String(i), b));
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

/** Ordinary Note creation historically stored an empty object with separate text. */
export function offlineDocument(content: unknown, plainText: unknown): Json | undefined {
  if (!content || typeof content !== "object" || Array.isArray(content)) return;
  const doc = content as Json;
  if (doc.type === "doc" && Array.isArray(doc.content) && doc.content.length) return doc;
  const emptyDocument = doc.type === "doc" && (doc.content === undefined || Array.isArray(doc.content));
  if (!emptyDocument && Object.keys(doc).length !== 0) return;
  const text = !emptyDocument && typeof plainText === "string" ? plainText : "";
  // Blank paragraphs represent separators. Preserve the stored text, including
  // whitespace and line breaks inside a paragraph, as ordinary editor text.
  return {
    type: "doc",
    content: text.split("\n\n").map((paragraph) => paragraph
      ? { type: "paragraph", content: [{ type: "text", text: paragraph }] }
      : { type: "paragraph" }),
  };
}

export function stateMatchesDocument(state: Buffer, body: Json) {
  return equal(blocks(load(state)), body.content);
}

export function offlineStateBlocks(state: Buffer) {
  return blocks(load(state));
}

// Replay only a complete chain of ordinary editor revisions. Checking every
// transition prevents an insertion followed by removal from hiding a boundary.
export function advanceState(state: Buffer, revisions: Json[]) {
  const doc = load(state);
  const before = blocks(doc);
  const ids = blockIds({ content: before });
  if (ids.includes(null) || new Set(ids).size !== ids.length) return;
  for (const revision of revisions) {
    if (!Array.isArray(revision.content) || !equal(ids, blockIds(revision))) return;
    for (const [i, node] of revision.content.entries()) {
      if (node.type !== before[i]?.type) return;
      if (!equal(node, slots(doc).get(String(i)))) slots(doc).set(String(i), node);
    }
  }
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

function normalizedIds(content: Json[]): Json[] {
  return (withLegacyNoteItemIds({ content }).content) as Json[];
}

// A slot is one whole Tiptap subtree. Never run the Yjs decoder on untrusted
// updates. Construct the delta on an isolated copy of the persisted ancestor.
export function mergeBody(
  base: Buffer,
  head: Buffer,
  edit: Extract<OfflineChange, { kind: "edit" }>,
  stale: boolean,
) {
  const local = load(base),
    current = load(head);
  const original = blocks(local), remoteOriginal = blocks(current);
  if ((edit.schemaVersion ?? 1) < NOTE_BODY_SCHEMA_VERSION && noteBodyUsesNewSchema({ content: remoteOriginal })) {
    throw new NoteBodyError("note_body_schema_unsupported", "Reload Rainver to edit this Note's content");
  }
  const before = normalizedIds(original), remote = normalizedIds(remoteOriginal);
  const next = before.slice(0, edit.length);
  for (const [key, value] of Object.entries(edit.slots)) {
    if (+key >= edit.length) invalid();
    next[+key] = value;
  }
  if (next.length !== edit.length) invalid();
  const body = validateBody({ type: "doc", content: next }, before);
  const clean = body.content as Json[];
  const ids = blockIds({ content: before });
  const structural =
    ids.includes(null) || new Set(ids).size !== ids.length ||
    !equal(ids, blockIds(body)) ||
    before.some((node, i) => node.type !== clean[i]?.type);
  if (stale && (structural || !equal(ids, blockIds({ content: remote })))) return null;
  const expected = remote.slice(0, edit.length);
  const vector = Y.encodeStateVector(local);
  const settled = new Map<number, Json>();
  for (let i = 0; i < Math.max(before.length, clean.length); i++) {
    if (equal(before[i], clean[i])) continue;
    if (stale && !equal(before[i], remote[i])) {
      if (equal(clean[i], remote[i])) continue;
      const combined = before[i] && clean[i] && remote[i] && mergeNoteListSlot(before[i]!, clean[i]!, remote[i]!);
      if (!combined) return null;
      settled.set(i, combined);
      expected[i] = combined;
      continue;
    }
    if (stale && clean[i] && !equal(original[i], remoteOriginal[i])) {
      // A previous writer may have populated only the legacy item IDs in this
      // slot. Its Yjs value changed, even though the normalized content did not.
      settled.set(i, clean[i]!);
      expected[i] = clean[i]!;
      continue;
    }
    if (i >= clean.length) slots(local).delete(String(i));
    else {
      slots(local).set(String(i), clean[i]!);
      expected[i] = clean[i]!;
    }
  }
  Y.applyUpdate(current, Y.encodeStateAsUpdate(local, vector));
  for (const [index, block] of settled) slots(current).set(String(index), block);
  const actual = blocks(current);
  // Normalise only unchanged legacy slots. A newly authored unnumbered
  // item is assigned a random UUID by the writer, never a position-derived ID.
  const merged = actual.map((node, i) => equal(node, remoteOriginal[i]) ? remote[i]! : node);
  if (!equal(expected, merged)) return null;
  for (const [index, block] of merged.entries()) {
    if (!equal(block, actual[index])) slots(current).set(String(index), block);
  }
  return {
    body: validateBody({ type: "doc", content: merged }, remote),
    structural,
    state: Buffer.from(Y.encodeStateAsUpdate(current)),
  };
}
