import * as Y from "yjs";
import { z } from "zod";
import { isDeepStrictEqual as equal } from "node:util";
import {
  type OfflineChange,
  NOTE_BLOCK_REFERENCE_NODE,
  NOTE_QUERY_NODE,
  NOTE_POINTER_NODE,
  NoteBlockReferenceSchema,
  NoteQueryDefinitionSchema,
} from "@rainver/protocol";
import { HttpError } from "../routeUtils/common.js";
import { blockIds } from "./noteBlockIds.js";
import { stripNoteAtomPayloads } from "./noteBlockReferences.js";

type Json = Record<string, unknown>;
function invalid(): never {
  throw new HttpError(422, "Invalid note document");
}

const nodes = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "bulletList",
  "orderedList",
  "listItem",
  "horizontalRule",
  "hardBreak",
  "text",
]);
const atoms = new Map<string, { safeParse(value: unknown): { success: boolean } }>([
  [NOTE_BLOCK_REFERENCE_NODE, NoteBlockReferenceSchema],
  [NOTE_QUERY_NODE, NoteQueryDefinitionSchema],
]);

// Limit recursion before calling any recursive normalizer or digest.
export function checkPayload(value: unknown, depth = 0) {
  if (depth > 80) invalid();
  if (typeof value === "string" && value.includes("\0")) invalid();
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key) || key.includes("\0")) invalid();
      checkPayload(child, depth + 1);
    }
  }
}
const blockAttributes = z
  .object({
    blockId: z.string().min(1).max(256).nullish(),
    id: z.string().max(256).nullish(),
    level: z.number().int().min(1).max(6).optional(),
    start: z.number().int().nullish(),
    type: z.string().max(32).nullish(),
    language: z.string().max(128).nullish(),
  })
  .strict();
// Tiptap's default link protocols. Relative URLs and fragments have no scheme.
// Inspect the scheme after removing whitespace as the editor does, while
// refusing control characters outright and preserving the authored URL.
const linkProtocols = /^(?:https?|ftps?|mailto|tel|callto|sms|cid|xmpp)$/i;
const href = z.string().refine((value) => {
  if (/[\x00-\x1f\x7f-\x9f]/.test(value)) return false;
  const normalized = value.replace(/[\s\u1680\u180e\u2000-\u2029\u205f\u3000]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalized)?.[1];
  return normalized.length > 0 && (!scheme || linkProtocols.test(scheme));
});
const markSchema = z
  .union([
    z.object({ type: z.enum(["bold", "italic", "underline", "strike", "code"]) }).strict(),
    z
      .object({
        type: z.literal("link"),
        attrs: z
          .object({
            href,
            target: z.string().max(64).nullish(),
            rel: z.string().max(256).nullish(),
            class: z.string().max(256).nullish(),
            title: z.string().max(1024).nullish(),
          })
          .strict(),
      })
      .strict(),
  ])
  .array()
  .max(12);

function validate(node: unknown, parent: string) {
  if (!node || typeof node !== "object" || Array.isArray(node)) invalid();
  const { type, attrs, content, marks, text } = node as Json;
  if (typeof type !== "string" || (attrs != null && (typeof attrs !== "object" || Array.isArray(attrs))))
    invalid();
  const inline = ["text", "hardBreak", NOTE_POINTER_NODE].includes(type);
  if (inline !== ["paragraph", "heading", "codeBlock"].includes(parent)) invalid();
  if ((type === "listItem") !== ["orderedList", "bulletList"].includes(parent)) invalid();
  const definition = atoms.get(type);
  const atom = definition || type === NOTE_POINTER_NODE;
  if (definition ? !definition.safeParse(attrs).success : !atom && !nodes.has(type)) invalid();
  if (type === "text" ? typeof text !== "string" || !text : text !== undefined) invalid();
  if (Object.keys(node).some((k) => !["type", "content", "attrs", "marks", "text"].includes(k))) invalid();
  if (attrs != null && !atom && !blockAttributes.safeParse(attrs).success) invalid();
  if (atom && attrs && !blockAttributes.shape.blockId.safeParse((attrs as Json).blockId).success) invalid();
  if (marks !== undefined && (!inline || !markSchema.safeParse(marks).success)) invalid();
  if (parent === "codeBlock" && (type !== "text" || marks !== undefined)) invalid();
  if (
    ["blockquote", "listItem", "orderedList", "bulletList"].includes(type) &&
    (!Array.isArray(content) || !content.length || (type === "listItem" && content[0]?.type !== "paragraph"))
  )
    invalid();
  if (content !== undefined) {
    if (!Array.isArray(content) || atom || inline || type === "horizontalRule") invalid();
    for (const child of content) validate(child, type);
  }
}

export function validateBody(body: Json, previous: Json[] = []) {
  if (!Array.isArray(body.content) || JSON.stringify(body).length > 2_000_000) invalid();
  for (const node of body.content) validate(node, "doc");
  const old = blockIds({ content: previous });
  const ids = blockIds(body);
  const seen = new Map<string, number>();
  ids.forEach((id, i) => {
    if (!id) return;
    const first = seen.get(id);
    if (first !== undefined && (old[first] !== id || old[i] !== id)) invalid();
    if (first === undefined) seen.set(id, i);
  });
  return stripNoteAtomPayloads(body);
}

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
  const emptyDocument = doc.type === "doc" && Array.isArray(doc.content);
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
  const before = blocks(local),
    remote = blocks(current);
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
  for (let i = 0; i < Math.max(before.length, clean.length); i++) {
    if (equal(before[i], clean[i])) continue;
    if (stale && !equal(before[i], remote[i]) && !equal(clean[i], remote[i])) return null;
    if (i >= clean.length) slots(local).delete(String(i));
    else {
      slots(local).set(String(i), clean[i]!);
      expected[i] = clean[i]!;
    }
  }
  Y.applyUpdate(current, Y.encodeStateAsUpdate(local, vector));
  const merged = blocks(current);
  if (!equal(expected, merged)) return null;
  return {
    body: validateBody({ type: "doc", content: merged }, remote),
    structural,
    state: Buffer.from(Y.encodeStateAsUpdate(current)),
  };
}
