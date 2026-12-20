import { z } from "zod";

export const MY_NOTES_PAGE_SIZE = 30;
export const MY_NOTES_STAR_LIMIT = 100;
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,36}$/).refine(value => !Object.prototype.hasOwnProperty.call(Object.prototype, value));
const status = z.enum(["active", "archived", "deleted"]);
export const MyNotesQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  source: key.optional(),
  project: key.optional(),
  folder: key.optional(),
  personal_folder: key.optional(),
  tag: z.string().trim().regex(/^#?[\p{L}\p{N}_-]{1,64}$/u).optional(),
  status: status.optional(),
  lookup: z.literal("all_states").optional(),
  view: z.enum(["all", "recent", "favorites"]).optional(),
  starred: z.string().transform(value => value.split(",")).pipe(z.array(key).min(1).max(MY_NOTES_STAR_LIMIT)).optional(),
  before: z.string().datetime({ precision: 6 }).optional(),
  after_id: key.optional(),
  after_rank: z.coerce.number().finite().optional(),
}).refine(value => !value.lookup || (value.starred && !value.status)).refine(value => Boolean(value.before) === Boolean(value.after_id) &&
  (value.after_rank === undefined ? !(value.before && value.personal_folder) : Boolean(value.before && value.personal_folder)));
export type MyNotesQuery = z.output<typeof MyNotesQuerySchema>;

export interface MyNoteTarget {
  id: string;
  space_id: string;
}

export interface MyNoteRow extends MyNoteTarget {
  title: string;
  space_name: string;
  version?: number;
  updated_at: string;
  project_id: string | null;
  status: z.infer<typeof status>;
  restore_status: "active" | "archived";
  favorite: boolean;
  position: number | null;
  can_edit: boolean;
  can_read_content?: boolean;
}

export interface MyNotesPage {
  items: MyNoteRow[];
  has_more: boolean;
}

export interface MyNotesFolder {
  id: string;
  space_id: string;
  name: string;
  parent_id: string | null;
  project_id: string | null;
  sort_order: number;
}

export interface MyNotesProject {
  id: string;
  space_id: string;
  name: string;
  pinned: boolean;
  hidden: boolean;
  collapsed: boolean;
  shortcut: boolean;
}

export interface MyNotesOrganizer {
  personal_space_id: string | null;
  spaces: { id: string; name: string }[];
  inbox?: MyNotesFolder;
  source_folders?: MyNotesFolder[];
  folders: MyNotesFolder[];
  projects: MyNotesProject[];
}

const target = z.object({ id: key, space_id: key }).strict();
export const MyNotesChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("favorite"), note: target, enabled: z.boolean() }).strict(),
  z.object({ kind: z.literal("import_favorites"), ids: z.array(key).max(MY_NOTES_STAR_LIMIT) }).strict(),
  z.object({ kind: z.literal("place"), note: target, folder: key,
    position: z.number().finite().min(-1e14).max(1e14).optional() }).strict(),
  z.object({ kind: z.literal("reorder"), note: target, folder: key,
    direction: z.enum(["up", "down"]) }).strict(),
  z.object({ kind: z.literal("remove"), note: target, folder: key }).strict(),
  z.object({ kind: z.literal("project"), id: key, space_id: key,
    field: z.enum(["pinned", "hidden", "collapsed", "shortcut"]), enabled: z.boolean() }).strict(),
]);
export type MyNotesChange = z.infer<typeof MyNotesChangeSchema>;
export const MY_NOTES_OPERATION_SCHEMAS = {
  "notes.organizer.change": { input: MyNotesChangeSchema, output: z.object({ updated: z.literal(true) }).strict() },
} as const;

export const NOTE_POINTER_NODE = "notePointer";
export const NotePointerSchema = z.object({
  spaceId: key, noteId: key, sourceBlockId: z.string().min(1).max(256).nullable(),
  version: z.number().int().positive().max(2147483647).nullable(),
});
export type NotePointer = z.infer<typeof NotePointerSchema>;
export const MyNotePreviewQuery = NotePointerSchema.extend({
  host: key, hostSpace: key,
  version: z.coerce.number().int().positive().max(2147483647).nullable().default(null),
  sourceBlockId: NotePointerSchema.shape.sourceBlockId.default(null),
}).strict();
export interface MyNotePreview {
  title: string;
  space: string;
  text: string;
}
export const MyNoteGraphQuery = z.object({
  citations: z.literal("only").optional(),
  root: key.optional(), depth: z.coerce.number().int().min(1).max(3).default(1),
  source: key.optional(), project: key.optional(), folder: key.optional(), personal_folder: key.optional(),
}).strict().refine(q => !q.citations || Boolean(q.root && !q.source && !q.project && !q.folder && !q.personal_folder));
export interface MyNoteCitation {
  id: string;
  title: string;
  space: string;
  path: string;
}
export interface MyNoteGraph {
  graph: import("./graphProjection.js").GraphProjection;
  incoming: MyNoteCitation[];
  outgoing: MyNoteCitation[];
}
