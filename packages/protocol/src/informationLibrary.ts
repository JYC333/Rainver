import { z } from "zod";
import { IdSchema } from "./common.js";

/**
 * Personal Information Library (`/me/information-library`): the person's own retained copies of public originals.
 * Each entry stays in the Space it was collected in and is readable only by its owner while they are an active
 * member there; it outlives the follow, Project and Source that collected it. Nothing here is released to a model,
 * shared with another member, or copied between Spaces.
 */

export const INFORMATION_LIBRARY_STATUSES = ["retained", "removed", "blocked"] as const;
export const INFORMATION_LIBRARY_BASES = ["follow", "favorite", "kept"] as const;
export const InformationLibraryBasisSchema = z.enum(INFORMATION_LIBRARY_BASES);

export const InformationLibraryOriginSchema = z.object({
  source_item_id: IdSchema,
  basis: InformationLibraryBasisSchema,
  goal_id: IdSchema.nullable(),
  /** Null when the owner no longer reads the Project (the origin itself is kept). */
  project_id: IdSchema.nullable(),
  project_name: z.string().nullable(),
  source_name: z.string().nullable(),
  source_url: z.string().nullable(),
  first_collected_at: z.string(),
  last_collected_at: z.string(),
}).strict();
export type InformationLibraryOrigin = z.infer<typeof InformationLibraryOriginSchema>;

export const InformationLibraryEntrySummarySchema = z.object({
  id: IdSchema,
  space_id: IdSchema,
  space_name: z.string().nullable(),
  space_kind: z.enum(["personal", "household", "team"]),
  title: z.string(),
  url: z.string().nullable(),
  status: z.enum(INFORMATION_LIBRARY_STATUSES),
  basis: InformationLibraryBasisSchema,
  published_at: z.string().nullable(),
  first_retained_at: z.string(),
  last_collected_at: z.string(),
  /** A later genuine collection retained it again after the owner removed it. */
  recollected_at: z.string().nullable(),
  version_count: z.number().int().nonnegative(),
  byte_size: z.number().int().nonnegative(),
  excerpt: z.string().nullable(),
  /** The owner's own reading state of any origin item (reused from Reading), else unread. */
  read_status: z.enum(["unread", "skimmed", "read", "discussed"]),
  favorite: z.boolean(),
  origins: z.array(InformationLibraryOriginSchema),
  /** Other retained entries of the owner with the identical normalized text (each keeps its own origins). */
  same_text_entry_ids: z.array(IdSchema),
  /**
   * Only in a Project view (`space_id` + `project_id`), where `origins` list that Project's alone: true when the
   * merged result also reaches outside the Project (an origin elsewhere, or a same-text entry without an origin here).
   * Removing or blocking acts on the whole result, so a Project view leaves that to My library. Always false otherwise.
   */
  scope_partial: z.boolean(),
}).strict();
export type InformationLibraryEntrySummary = z.infer<typeof InformationLibraryEntrySummarySchema>;

export const InformationLibraryQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
  basis: InformationLibraryBasisSchema.optional(),
  status: z.enum(["retained", "blocked"]).default("retained"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(200).optional(),
}).strict().refine(q => !q.project_id || q.space_id, { message: "project_id requires space_id", path: ["project_id"] });
export type InformationLibraryQuery = z.infer<typeof InformationLibraryQuerySchema>;

export const InformationLibraryListSchema = z.object({
  entries: z.array(InformationLibraryEntrySummarySchema),
  next_cursor: z.string().nullable(),
  usage: z.object({
    entries: z.number().int().nonnegative(),
    versions: z.number().int().nonnegative(),
    /** UTF-8 size of the retained text. */
    text_bytes: z.number().int().nonnegative(),
    /** Size PostgreSQL actually stores after compression. */
    stored_bytes: z.number().int().nonnegative(),
  }).strict(),
}).strict();
export type InformationLibraryList = z.infer<typeof InformationLibraryListSchema>;

/**
 * The Information Library's default search (`GET /me/information-library/search?q=`): the person's own retained copies
 * merged, in this response only, with what they read live now in the Projects they read and their own personal
 * material (follows, saved links, uploads, page monitoring), each through its own original gate at read time. Nothing
 * is copied: a live result keeps its original permission (no copy is made for an old capture without public proof, an
 * upload or a page observation), and losing access removes its live copies at once while a retained copy, which has its
 * own owner-only gate, stays. `space_id` + `project_id` narrows both parts on the server after the Project read
 * (`information_scope_unavailable` otherwise). A copy read only in summary is matched by its title alone and never
 * merged; full copies merge by address and by identical normalized text (similar text is not merged).
 */
export const InformationLibrarySearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  space_id: IdSchema.optional(),
  project_id: IdSchema.optional(),
  /** `text`: only live material read in full whose extracted text has the words, for a page that searches titles itself (Reading, a Project's Materials). */
  match: z.enum(["all", "text"]).default("all"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(4200).optional(),
}).strict().refine(q => !q.project_id || q.space_id, { message: "project_id requires space_id", path: ["project_id"] });
export type InformationLibrarySearchQuery = z.infer<typeof InformationLibrarySearchQuerySchema>;

export const InformationLibrarySearchRetainedSchema = z.object({
  entry_id: IdSchema,
  space_id: IdSchema,
  space_name: z.string().nullable(),
  /** When the retained text was last captured from a public original (its own time, not the live item's). */
  captured_at: z.string(),
  version_count: z.number().int().nonnegative(),
  /** This copy's own standing: the kept text as of `captured_at`, vouched for by its public capture. */
  freshness: z.literal("retained"),
  trust: z.literal("public_capture"),
}).strict();

export const InformationLibrarySearchLiveSchema = z.object({
  space_id: IdSchema,
  space_name: z.string().nullable(),
  /** The Project it belongs to (read now), else null for the person's own personal material. */
  project: z.object({ id: IdSchema, name: z.string() }).strict().nullable(),
  source_item_id: IdSchema,
  /** What it is: a link or feed entry, an upload (`file`/`document`), or another collected kind. */
  item_type: z.string(),
  /** Read in full through its own gate now; a summary-only copy has no Reader link. */
  full_access: z.boolean(),
  reader_path: z.string().nullable(),
  collected_at: z.string(),
  /** This copy's own standing: current, read under its own original permission (never copied). */
  freshness: z.literal("live"),
  trust: z.literal("original_permission"),
}).strict();

export const InformationLibrarySearchResultSchema = z.object({
  /**
   * The merged result: an address (`url:`, or `urlh:` + MD5 for a very long one), identical text at several addresses
   * (`text:`), a summary-only or address-less copy on its own (`item:`), or a retained entry without address (`entry:`).
   */
  key: z.string(),
  /** A summary-only copy contributes its title only: never its address, excerpt or text. */
  title: z.string().nullable(),
  /** An address the person may see (a retained copy's or a full copy's); null when only summary copies match. */
  url: z.string().nullable(),
  published_at: z.string().nullable(),
  /** Earliest and latest time any part of this result was collected or captured. */
  first_seen_at: z.string(),
  last_seen_at: z.string(),
  retained: z.array(InformationLibrarySearchRetainedSchema),
  live: z.array(InformationLibrarySearchLiveSchema),
  /** `live` while a live copy is read now (current), else `retained` (the kept text as of `captured_at`). */
  freshness: z.enum(["live", "retained"]),
  /**
   * How far the text is vouched for: `public_capture` for a retained copy proven captured from a public Source;
   * `original_permission` for a live copy, read under its own permission and never copied.
   */
  trust: z.enum(["public_capture", "original_permission"]),
  /** The person's own furthest reading state, Reader progress (0–1) and star across every copy shown. */
  read_status: z.enum(["unread", "skimmed", "read", "discussed"]),
  progress: z.number().min(0).max(1),
  favorite: z.boolean(),
}).strict();
export type InformationLibrarySearchResult = z.infer<typeof InformationLibrarySearchResultSchema>;

export const InformationLibrarySearchListSchema = z.object({
  results: z.array(InformationLibrarySearchResultSchema),
  next_cursor: z.string().nullable(),
}).strict();
export type InformationLibrarySearchList = z.infer<typeof InformationLibrarySearchListSchema>;

export const InformationLibraryVersionSchema = z.object({
  id: IdSchema, captured_at: z.string(), byte_size: z.number().int().nonnegative(), current: z.boolean(),
}).strict();

export const InformationLibraryDiffLineSchema = z.object({ kind: z.enum(["same", "added", "removed"]), text: z.string() }).strict();

export const InformationLibraryEntryDetailSchema = z.object({
  entry: InformationLibraryEntrySummarySchema,
  versions: z.array(InformationLibraryVersionSchema),
  version_id: IdSchema,
  text: z.string(),
  /** Present with `compare=<older version id>`: line changes from that version to `version_id`; null when too large. */
  compare: z.object({ from_version_id: IdSchema, lines: z.array(InformationLibraryDiffLineSchema).nullable() }).strict().nullable(),
  /** The live Reader for an origin the owner still reads in full there, else null (the retained text is shown). */
  live_reader_path: z.string().nullable(),
}).strict();
export type InformationLibraryEntryDetail = z.infer<typeof InformationLibraryEntryDetailSchema>;

export const InformationLibraryBackfillPreviewSchema = z.object({
  spaces: z.array(z.object({
    space_id: IdSchema, space_name: z.string().nullable(),
    new_entries: z.number().int().nonnegative(), new_versions: z.number().int().nonnegative(),
    skipped_removed_or_blocked: z.number().int().nonnegative(),
    /** Originals in this window whose public capture cannot be proven (e.g. collected before capture evidence); never re-fetched. */
    skipped_unproven: z.number().int().nonnegative(),
  }).strict()),
  /** False when there is more than one backfill run can handle; a run from the same `cursor` acts on this window. */
  complete: z.boolean(),
  /** Echo of the position this window starts at (null: the beginning); pass it to the run that applies it. */
  cursor: z.string().nullable(),
  /** Where the next window starts, past every candidate read here whether or not it could be proven. */
  next_cursor: z.string().nullable(),
}).strict();
export type InformationLibraryBackfillPreview = z.infer<typeof InformationLibraryBackfillPreviewSchema>;

/** Opaque backfill position (`next_cursor` of a preview or run); an altered one refuses `information_library_cursor_invalid`. */
export const InformationLibraryBackfillCursorSchema = z.string().min(1).max(600);
export const InformationLibraryBackfillQuerySchema = z.object({ cursor: InformationLibraryBackfillCursorSchema.optional() }).strict();

const EntryReceipt = z.object({ entry_id: IdSchema, status: z.enum(INFORMATION_LIBRARY_STATUSES) }).strict();

export const INFORMATION_LIBRARY_OPERATION_SCHEMAS = {
  "information.library.keep": {
    input: z.object({ space_id: IdSchema, source_item_id: IdSchema }).strict(),
    output: EntryReceipt,
  },
  "information.library.remove": {
    /**
     * Removing deletes only the owner's own copy; `confirm` must be true. A merged same-text result is removed whole:
     * `entry_ids` must include every entry of each merged result it names, else `information_library_scope_changed`.
     */
    input: z.object({ entry_ids: z.array(IdSchema).min(1).max(100), confirm: z.literal(true) }).strict(),
    output: z.object({ removed: z.number().int().nonnegative() }).strict(),
  },
  "information.library.block": {
    /**
     * Blocks the merged same-text result `entry_id` belongs to; `scope_entry_ids` is the whole result the person
     * confirmed (`entry.id` plus `same_text_entry_ids`) and must still match it, else `information_library_scope_changed`.
     */
    input: z.object({ entry_id: IdSchema, scope_entry_ids: z.array(IdSchema).min(1).max(100) }).strict(),
    output: z.object({ entry_id: IdSchema, status: z.enum(INFORMATION_LIBRARY_STATUSES), blocked: z.number().int().nonnegative() }).strict(),
  },
  "information.library.unblock": {
    input: z.object({ entry_id: IdSchema }).strict(),
    output: EntryReceipt,
  },
  "information.library.backfill": {
    /** `cursor`: the previewed window's start (omit for the beginning); the run stops at its bound and returns `next_cursor`. */
    input: z.object({ cursor: InformationLibraryBackfillCursorSchema.optional() }).strict(),
    output: z.object({ new_entries: z.number().int().nonnegative(), new_versions: z.number().int().nonnegative(), complete: z.boolean(), next_cursor: z.string().nullable() }).strict(),
  },
} as const;
