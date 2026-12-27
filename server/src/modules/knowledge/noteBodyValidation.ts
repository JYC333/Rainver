import { isNoteListItem, noteAnchorId, noteAnchors } from "@rainver/reader-document";
import { z } from "zod";
import { isDeepStrictEqual as equal } from "node:util";
import { richNoteAttrs } from "./noteRichContent.js";
import {
  NOTE_BLOCK_REFERENCE_NODE,
  NOTE_QUERY_NODE,
  NOTE_POINTER_NODE,
  NoteBlockReferenceSchema,
  NoteQueryDefinitionSchema,
  READING_EXCERPT_NODE,
  ReadingExcerptRefSchema,
} from "@rainver/protocol";
import { HttpError } from "../routeUtils/common.js";
import { blockIds } from "./noteBlockIds.js";
import { stripNoteAtomPayloads } from "./noteBlockReferences.js";

type Json = Record<string, unknown>;
export class NoteBodyError extends HttpError {
  constructor(code: "note_body_invalid" | "note_body_schema_unsupported", detail: string) {
    super(422, detail, { code, detail });
  }
}
export function invalid(): never {
  throw new NoteBodyError("note_body_invalid", "Invalid note document");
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
  [READING_EXCERPT_NODE, ReadingExcerptRefSchema],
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
export function allowedNoteHref(value: string) {
  if (/[\x00-\x1f\x7f-\x9f]/.test(value)) return false;
  const normalized = value.replace(/[\s\u1680\u180e\u2000-\u2029\u205f\u3000]/g, "");
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalized)?.[1];
  return normalized.length > 0 && (!scheme || linkProtocols.test(scheme));
}
const href = z.string().refine(allowedNoteHref);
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

function validate(node: unknown, parent: string, previous?: Json) {
  if (!node || typeof node !== "object" || Array.isArray(node)) invalid();
  const { type, attrs, content, marks, text } = node as Json;
  if (previous && equal(node, previous)) return;
  const old = previous?.type === type ? previous : undefined;
  if (typeof type !== "string" || (attrs != null && (typeof attrs !== "object" || Array.isArray(attrs))))
    invalid();
  const inline = ["text", "hardBreak", NOTE_POINTER_NODE, "inlineMath", "noteDate", "noteTaskLink"].includes(type);
  if (inline !== ["paragraph", "heading", "codeBlock", "detailsSummary"].includes(parent)) invalid();
  const constrained: Record<string, readonly string[]> = {
    orderedList: ["listItem"], bulletList: ["listItem"], taskList: ["taskItem"],
    table: ["tableRow"], tableRow: ["tableCell", "tableHeader"], details: ["detailsSummary", "detailsContent"],
  };
  if (constrained[parent] && !constrained[parent].includes(type)) invalid();
  if (["listItem", "taskItem", "tableRow", "tableCell", "tableHeader", "detailsSummary", "detailsContent"].includes(type)
      && !constrained[parent]?.includes(type)) invalid();
  const definition = atoms.get(type);
  const rich = Object.hasOwn(richNoteAttrs, type) ? richNoteAttrs[type] : undefined;
  const atom = definition || type === NOTE_POINTER_NODE || ["noteDate", "noteTaskLink", "inlineMath", "blockMath", "image", "noteBookmark", "noteAttachment"].includes(type);
  if (definition ? !definition.safeParse(attrs).success : !rich && !atom && !nodes.has(type)) invalid();
  if (rich && !rich.safeParse(attrs ?? {}).success && (!old || !equal(attrs, old.attrs))) invalid();
  if (type === "text" ? typeof text !== "string" || !text : text !== undefined) invalid();
  if (Object.keys(node).some((k) => !["type", "content", "attrs", "marks", "text"].includes(k))) invalid();
  if (attrs != null && !atom && !rich && !blockAttributes.safeParse(attrs).success) invalid();
  if (atom && attrs && !blockAttributes.shape.blockId.safeParse((attrs as Json).blockId).success) invalid();
  if (marks !== undefined && (!inline || !markSchema.safeParse(marks).success)) invalid();
  if (parent === "codeBlock" && (type !== "text" || marks !== undefined)) invalid();
  if (["blockquote", "listItem", "taskItem", "orderedList", "bulletList", "taskList", "table",
    "tableCell", "tableHeader", "details", "detailsContent", "noteCallout"].includes(type)
    && (!Array.isArray(content) || !content.length || (isNoteListItem(type) && content[0]?.type !== "paragraph"))) invalid();
  if (type === "details" && (!Array.isArray(content) || content.length !== 2 ||
      content[0]?.type !== "detailsSummary" || content[1]?.type !== "detailsContent")) invalid();
  if (content !== undefined) {
    if (!Array.isArray(content) || atom || inline || type === "horizontalRule") invalid();
    for (const [index, child] of content.entries()) validate(child, type, Array.isArray(old?.content) ? old.content[index] : undefined);
  }
}

export function validateBody(body: Json, previous: Json[] = []) {
  checkPayload(body);
  if (body.type === "doc" && body.content === undefined) body = { ...body, content: [] };
  if (body.type !== "doc" || !Array.isArray(body.content) || JSON.stringify(body).length > 2_000_000) invalid();
  const previousById = new Map(previous.flatMap(node => {
    const id = noteAnchorId(node);
    return id ? [[id, node] as const] : [];
  }));
  for (const [index, node] of body.content.entries()) {
    const id = node && typeof node === "object" ? noteAnchorId(node) : null;
    validate(node, "doc", id ? previousById.get(id) : previous[index]);
  }
  const old = blockIds({ content: previous });
  const ids = blockIds(body);
  const seen = new Map<string, number>();
  ids.forEach((id, i) => {
    if (!id) return;
    const first = seen.get(id);
    if (first !== undefined && (old[first] !== id || old[i] !== id)) invalid();
    if (first === undefined) seen.set(id, i);
  });
  const occupied = new Set(seen.keys());
  for (const node of noteAnchors(body)) {
    if (!isNoteListItem(node.type)) continue;
    const id = noteAnchorId(node);
    if (!id) continue;
    if (occupied.has(id)) invalid();
    occupied.add(id);
  }
  return stripNoteAtomPayloads(body);
}
