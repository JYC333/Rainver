import { z } from "zod";
import { IdSchema } from "./common.js";
import { ReadingItemSchema } from "./reading.js";

/**
 * The lists a person may read across every Space they belong to
 * (`GET /api/v1/me/lists/:list`). Each is an existing one-Space list; its own
 * filters apply unchanged in every Space.
 */
export const ALL_SPACES_LISTS = [
  "activity", "proposals", "tasks", "boards", "memory", "knowledge_items", "knowledge_sources",
  "focus_areas", "source_items", "artifacts", "sessions", "plans",
] as const;
export const AllSpacesListSchema = z.enum(ALL_SPACES_LISTS);
export type AllSpacesList = z.infer<typeof AllSpacesListSchema>;

/**
 * What each Space answered. A Space that refuses this list to the person (or
 * no longer has them as a member) is not named at all. `failed`: it could not
 * be read now, so the list is incomplete and says so.
 */
export const AllSpacesSourceSchema = z.object({
  space_id: IdSchema,
  status: z.enum(["ok", "failed"]),
  /** This Space's own total; null where its list has none or it failed. */
  total: z.number().int().nonnegative().nullable(),
});
export type AllSpacesSource = z.infer<typeof AllSpacesSourceSchema>;

/** Every row names the Space it was read in; it is opened and changed there alone. */
export const AllSpacesListPageSchema = z.object({
  items: z.array(z.object({ space_id: IdSchema }).passthrough()),
  /** Null when a list does not count its rows (`activity`). */
  total: z.number().int().nonnegative().nullable(),
  limit: z.number().int(),
  offset: z.number().int(),
  has_more: z.boolean(),
  spaces: z.array(AllSpacesSourceSchema),
});
export interface AllSpacesListPage<Row> {
  items: Array<Row & { space_id: string }>;
  total: number | null;
  limit: number;
  offset: number;
  has_more: boolean;
  spaces: AllSpacesSource[];
}

/** `GET /api/v1/me/reading`: the person's reading queues of every Space, merged. */
export const AllSpacesReadingPageSchema = z.object({
  items: z.array(ReadingItemSchema.extend({ space_id: IdSchema })),
  total: z.number().int().nonnegative(),
  next_cursor: z.string().nullable(),
  spaces: z.array(AllSpacesSourceSchema),
});
export type AllSpacesReadingPage = z.infer<typeof AllSpacesReadingPageSchema>;
