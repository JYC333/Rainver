import { z } from "zod";

export const OFFLINE_SCOPE_CHANGED = "offline_scope_changed";
export const OFFLINE_NOTE_DENIED = "offline_note_denied";
export const OFFLINE_ATTACHMENT_MAX_BYTES = 6 * 1024 * 1024;
export type OfflineAccessRefusal =
  | { code: typeof OFFLINE_SCOPE_CHANGED }
  | { code: typeof OFFLINE_NOTE_DENIED; detail: string };

const id = z.string().uuid();
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const block = z.object({ type: z.string().min(1).max(80) }).passthrough();
const body = z.object({ type: z.literal("doc"), content: z.array(block).max(10000) }).strict();
const title = z.string().trim().min(1).max(512);
const base = z
  .object({
    version: z.number().int().positive().max(2147483647),
    generation: id,
    metadata: hash,
    bodyScope: hash.optional(),
    stateHash: hash,
  })
  .strict();
const reviewed = { base, resolve: z.boolean().optional() };
const change = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), title, body, schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(), project: id.optional() }).strict(),
  // Changed Y.Map slots. The receiver alone constructs the binary update.
  z
    .object({
      kind: z.literal("edit"),
      base,
      schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
      length: z.number().int().min(0).max(10000),
      slots: z.record(z.string().regex(/^(0|[1-9]\d{0,3})$/), block),
      resolve: z.boolean().optional(),
    })
    .strict(),
  z.object({ kind: z.literal("display"), ...reviewed, mode: z.enum(["document", "outline"]).nullable() }).strict(),
  z.object({ kind: z.literal("rename"), ...reviewed, title }).strict(),
  z.object({ kind: z.literal("status"), ...reviewed, folder: id.optional(), status: z.enum(["active", "archived", "deleted"]) }).strict(),
  z.object({ kind: z.literal("favorite"), ...reviewed, enabled: z.boolean() }).strict(),
  z
    .object({
      kind: z.literal("place"),
      ...reviewed,
      folder: id,
      position: z.number().finite().min(-1e14).max(1e14).optional(),
    })
    .strict(),
  z.object({ kind: z.literal("remove"), ...reviewed, folder: id }).strict(),
  z
    .object({
      kind: z.literal("upload"),
      ...reviewed,
      filename: z
        .string()
        .min(1)
        .max(255)
        .regex(/^[^/\\\x00-\x1f]+$/),
      data: z
        .string()
        .max(4 * Math.ceil(OFFLINE_ATTACHMENT_MAX_BYTES / 3))
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
    })
    .strict(),
]);
// Better Auth user IDs are opaque application IDs, including IDs that are
// not UUIDs. The server compares the supplied value to the resolved person.
const scopeId = z.string().regex(/^[a-zA-Z0-9_-]{1,36}$/);
const scope = { account: scopeId, space: scopeId };
export const OfflineNoteRequest = z.discriminatedUnion("action", [
  z.object({ ...scope, action: z.literal("list") }).strict(),
  z.object({ ...scope, action: z.literal("read"), note: id }).strict(),
  z.object({ ...scope, action: z.literal("download"), note: id, file: id }).strict(),
  z.object({ ...scope, action: z.literal("push"), note: id, operation: id, change }).strict(),
]);
export type OfflineNoteRequest = z.infer<typeof OfflineNoteRequest>;
export type OfflineChange = z.infer<typeof change>;
export type OfflineBase = z.infer<typeof base>;
export type OfflineBody = z.infer<typeof body>;
export interface OfflineNote {
  id: string;
  base: OfflineBase;
  state: string;
  detail: Record<string, unknown>;
  favorite: boolean;
  folders: Record<string, { removed: boolean; position: number }>;
  files: { id: string; filename: string; size: number }[];
}
export type OfflineResponse =
  | {
      result: "list";
      items: { id: string; base: OfflineBase | null }[];
      collections: Record<string, unknown>[];
    }
  | { result: "read" | "conflict" | "applied" | "replay"; note: OfflineNote; replayAtHead?: boolean }
  | { result: "download"; data: string };

export const OfflineMergeSuggestion = z.object({
  ...scope,
  note: id,
  provider: scopeId,
  ancestor: base,
  head: base,
  block: z.string().min(1).max(256),
  text: z.string().max(3000),
}).strict();
export type OfflineMergeSuggestion = z.infer<typeof OfflineMergeSuggestion>;

/** A suggestion takes only an unlinked text block from each side. */
export function offlineMergeBlockText(block: OfflineBody["content"][number] | undefined) {
  if (!block || !["paragraph", "heading"].includes(block.type)) return;
  if (block.content === undefined) return "";
  if (!Array.isArray(block.content)) return;
  const text: string[] = [];
  for (const child of block.content) {
    if (child?.type !== "text" || typeof child.text !== "string" || child.marks?.length || child.content) return;
    text.push(child.text);
  }
  const value = text.join("");
  return value.length <= 3000 ? value : undefined;
}
