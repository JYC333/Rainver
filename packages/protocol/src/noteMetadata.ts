import { z } from "zod";

const id = z.string().min(1).max(36);
const label = z.string().trim().min(1).max(120);
export const NoteDate = z.string().date();
export const NoteTag = z.string().trim().max(100).regex(/^[\p{L}\p{N}_-]+(?:\/[\p{L}\p{N}_-]+)*$/u);
export const NotePropertyKind = z.enum(["text", "number", "select", "multi_select", "date", "checkbox", "url", "note"]);
export const NotePropertyDefinition = z.object({
  id: id.regex(/^[a-zA-Z0-9_-]+$/).refine(value => !Object.prototype.hasOwnProperty.call(Object.prototype, value) && value !== "prototype"), label, label_zh: label.optional(), kind: NotePropertyKind,
  show: z.enum(["always", "nonempty", "hidden"]),
  order: z.number().finite().optional(),
  options: z.array(z.object({ id, label, label_zh: label.optional() }).strict()).max(40).optional(),
}).strict().superRefine((definition, ctx) => {
  const options = definition.options ?? [];
  if (new Set(options.map(option => option.id)).size !== options.length ||
      (options.length && definition.kind !== "select" && definition.kind !== "multi_select")) {
    ctx.addIssue({ code: "custom", message: "Invalid property options" });
  }
});
export const NotePropertyValue = z.union([
  z.string().max(4000), z.number().finite(), z.boolean(), z.array(id).max(40), z.null(),
]);
export const NoteTemplate = z.object({
  id, label, label_zh: label.optional(),
  body: z.record(z.string(), z.unknown()),
  values: z.record(id, NotePropertyValue),
}).strict();
export const NoteTypeInput = z.object({
  name: label, name_zh: label.nullish(), display_mode: z.enum(["document", "outline"]),
  agent_private: z.boolean(), active: z.boolean(),
  properties: z.array(NotePropertyDefinition).max(32),
  templates: z.array(NoteTemplate).max(12),
  expected_revision: z.number().int().positive().optional(), confirm_private: z.boolean().optional(),
}).strict().superRefine((type, ctx) => {
  if (new Set(type.properties.map(property => property.id)).size !== type.properties.length ||
      new Set(type.templates.map(template => template.id)).size !== type.templates.length) {
    ctx.addIssue({ code: "custom", message: "Duplicate property or template identity" });
  }
});
export const NotePropertyPatch = z.object({
  property_id: id, value: NotePropertyValue, definition: NotePropertyDefinition.optional(),
  expected: z.number().int().nonnegative(),
}).strict();
const propertyChange = z.object({ action: z.literal("property"), ...NotePropertyPatch.shape }).strict();
const tagChange = z.object({ action: z.literal("tag"), tag: NoteTag, present: z.boolean() }).strict();
const todoChange = z.object({ action: z.literal("todo"), block_id: z.string().min(1).max(256), checked: z.boolean(), expected_checked: z.boolean().optional() }).strict();
export const AgentNoteMetadataInput = z.discriminatedUnion("action", [propertyChange, tagChange, todoChange]);
export const NoteMetadataInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("type"), type_id: id.nullable(), confirm_private: z.boolean().optional() }).strict(),
  propertyChange, tagChange,
  z.object({ action: z.literal("remove_local"), property_id: id, expected: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal("local_display"), property_id: id, expected: z.number().int().nonnegative(),
    show: z.enum(["always", "nonempty", "hidden"]), order: z.number().finite() }).strict(),
  z.object({ action: z.literal("template"), template_id: id }).strict(),
  todoChange,
  z.object({ action: z.literal("grant"), agent_id: id, mode: z.enum(["off", "read", "write"]) }).strict(),
  z.object({ action: z.literal("restore"), revision: z.number().int().nonnegative(), expected: z.number().int().nonnegative(), confirm_private: z.boolean().optional() }).strict(),
]);
export const NoteViewDefinition = z.object({
  mode: z.enum(["list", "table", "board", "calendar"]).default("list"),
  type_id: id.optional(), q: z.string().max(200).optional(), tag: NoteTag.optional(),
  property_id: id.optional(), property_value: z.string().max(200).optional(),
  group_by: id.optional(),
  unscheduled: z.literal("true").optional(),
  date_from: NoteDate.optional(), date_before: NoteDate.optional(),
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  view_space: id.optional(),
  /** The part of the workbench a view stays within, with the same members as its list. */
  project: id.optional(), folder: id.optional(), personal_folder: id.optional(), subfolders: z.literal("true").optional(), favorites: z.literal("true").optional(),
  sort: z.enum(["recent", "title", "property"]).default("recent"),
}).strict();
export interface StoredNoteProperty {
  definition: z.infer<typeof NotePropertyDefinition>;
  value: z.infer<typeof NotePropertyValue>;
  revision: number;
  local: boolean;
  target_title?: string | null;
  target_unavailable?: boolean;
}
export type NoteMetadataChange = z.infer<typeof NoteMetadataInput>;
export type NoteView = z.infer<typeof NoteViewDefinition>;
export type NoteType = Omit<z.infer<typeof NoteTypeInput>, "expected_revision" | "confirm_private"> & {
  id: string; space_id: string; revision: number; builtin: string | null;
};
export interface NoteMetadata {
  type_id: string | null;
  revision: number;
  values: Record<string, StoredNoteProperty>;
  tags: { tag: string; from_body: boolean; manual: boolean }[];
  can_edit: boolean;
  can_manage_grants: boolean;
  grants: { agent_id: string; agent_name: string; mode: "off" | "read" | "write" }[];
}

/** Owner's local snapshot. Related Note targets and grants are never cached. */
export interface OfflineNoteMetadata {
  type_id: string | null;
  type_name: string | null;
  type_name_zh: string | null;
  revision: number;
  type_revision: number;
  properties: NoteType["properties"];
  values: Record<string, StoredNoteProperty>;
  tags: NoteMetadata["tags"];
}
