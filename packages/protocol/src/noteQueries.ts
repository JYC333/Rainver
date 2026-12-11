import { z } from "zod";

export const NOTE_QUERY_NODE = "noteQuery";
export const NOTE_QUERY_RESULT_LIMIT = 20;
export const NOTE_QUERY_KEYWORD_LIMIT = 200;

const id = z.string().min(1).max(36);
export const NoteQueryFiltersSchema = z.object({
  project_id: id.nullable(),
  collection_id: id.nullable(),
  status: z.enum(["active", "archived"]),
  q: z.string().trim().max(NOTE_QUERY_KEYWORD_LIMIT),
});

export const NoteQueryDefinitionSchema = NoteQueryFiltersSchema.extend({
  view: z.enum(["list", "table"]),
});

const EmbeddedNoteQueryRequestSchema = NoteQueryFiltersSchema.strict().extend({
  host_note_id: id,
  project_id: id.nullable().default(null),
  collection_id: id.nullable().default(null),
});

export const NoteQueryRequestSchema = z.union([
  EmbeddedNoteQueryRequestSchema,
  NoteQueryFiltersSchema.strict().extend({
    project_id: id,
    collection_id: z.null(),
  }),
]);

export type NoteQueryDefinition = z.infer<typeof NoteQueryDefinitionSchema>;
export type NoteQueryRequest = z.infer<typeof NoteQueryRequestSchema>;

export interface NoteQueryResult {
  items: { id: string; title: string; excerpt: string | null; status: string }[];
  has_more: boolean;
}
