import { z } from "zod";

/** The documents the Reader shows as text. */
export const ReaderDocumentTypeSchema = z.enum(["source_item", "source_snapshot", "research_report", "research_notebook"]);
/** Those, and one version of a PDF: what write receipts and the document note name. */
export const ReaderTargetTypeSchema = z.enum([...ReaderDocumentTypeSchema.options, "file_version"]);

/** Retained readable bodies of one Source item, newest first. Not prompt versions. */
export const ReaderSourceVersionSchema = z.object({
  snapshot_id: z.string(), captured_at: z.string(), is_current: z.boolean(),
}).strict();
export type ReaderSourceVersion = z.infer<typeof ReaderSourceVersionSchema>;
export const ReaderSourceVersionsSchema = z.object({
  items: z.array(ReaderSourceVersionSchema), next_offset: z.number().int().nonnegative().nullable(),
}).strict();
export type ReaderSourceVersions = z.infer<typeof ReaderSourceVersionsSchema>;

/** The saved PDF original of a Source item. Its version is the raw snapshot; page links bind to it. Independent of any
 * extracted text: `text` only says how this version's text stands, and is never needed to read the PDF. Another version's
 * failure or text is never this one's. */
export const ReaderPdfOriginalSchema = z.object({
  original: z.object({
    snapshot_id: z.string(), title: z.string(), captured_at: z.string(), is_current: z.boolean(),
    /** What annotations and the reading place of this PDF belong to. Null while its bytes have not joined the stored files. */
    file_version_id: z.string().nullable(),
  }).strict().nullable(),
  text: z.enum(["current", "other_version", "none", "pending", "failed"]),
  /** The extracted text of exactly this version, when there is one. */
  text_snapshot_id: z.string().nullable(),
  /** The item shows some other readable text (an earlier version's, or an Agent's), whatever became of this one's. */
  other_text: z.boolean(),
  /** The item's latest own fetch, whatever it was for: whether an original may still arrive. */
  fetch: z.enum(["idle", "pending", "failed"]),
}).strict();
export type ReaderPdfOriginal = z.infer<typeof ReaderPdfOriginalSchema>;

export const ReaderAnnotationCreateSchema = z.object({
  document_type: ReaderDocumentTypeSchema,
  document_id: z.string().min(1),
  annotation_type: z.enum(["highlight", "comment", "excerpt", "bookmark"]),
  quote_text: z.string().min(1),
  anchor_json: z.record(z.string(), z.unknown()),
  color: z.string().optional(),
  label: z.string().optional(),
  /**
   * The body version the quote was taken on, as the document read named it (`artifact_id`, `source_snapshot_id`;
   * both null for a Source item's excerpt). The server proves it only when it is the version it actually parses and
   * shows the writer now and the quote is that body's text at the anchor's range; an annotation of a Source item without
   * a proven version is kept, and never given to the personal Assistant's model.
   */
  document_version: z.object({
    artifact_id: z.string().min(1).max(64).nullable(), source_snapshot_id: z.string().min(1).max(64).nullable(),
  }).strict().optional(),
}).strict();
export type ReaderAnnotationCreate = z.infer<typeof ReaderAnnotationCreateSchema>;

/**
 * A place in a Reader document, taken on one document version. The block's
 * ProseMirror position is exact only on that structure; the quote (start of the
 * block's text) and the text before it relocate it on another version; the
 * progress fraction is the last resort. All offsets are UTF-16 code units.
 */
export const ReaderPositionAnchorSchema = z.object({
  block_index: z.number().int().min(0).max(1_000_000),
  pm_pos: z.number().int().min(0).max(100_000_000),
  text_offset: z.number().int().min(0).max(100_000_000),
  quote: z.string().max(200),
  before_context: z.string().max(80),
}).strict();
export type ReaderPositionAnchor = z.infer<typeof ReaderPositionAnchorSchema>;

export const ReaderPositionMarkSchema = z.object({
  anchor: ReaderPositionAnchorSchema,
  progress: z.number().min(0).max(1),
}).strict();
export type ReaderPositionMark = z.infer<typeof ReaderPositionMarkSchema>;

/**
 * One position report. Rules (server): only a report on the document's
 * current version (both hashes, checked by the server) is applied; any other
 * is not accepted, whatever its time. A stored position from an earlier
 * version is replaced by the first current-version report. Within one version
 * `current` is replaced only by a report with a later `client_at` (a delayed
 * request or an older tab cannot move it back); `furthest` only grows, only
 * from reports that `dwelled` (reading, not scrolling past); `reset_furthest`
 * sets `furthest` to this report's `current` and wins over any report measured
 * before it. `client_at` orders reports of one version only, by the clients'
 * own clocks: a fast clock (up to the 5-minute limit) can outrank a correct
 * one, so it is a tie-breaker, not a proof of real order across devices.
 */
export const ReaderPositionWriteSchema = z.object({
  content_hash: z.string().min(1).max(128),
  structure_hash: z.string().min(1).max(128),
  current: ReaderPositionMarkSchema,
  dwelled: z.boolean().default(false),
  reset_furthest: z.boolean().default(false),
  client_at: z.string().datetime({ offset: true }),
}).strict();
export type ReaderPositionWrite = z.input<typeof ReaderPositionWriteSchema>;

export const ReaderPositionSchema = z.object({
  content_hash: z.string(),
  structure_hash: z.string(),
  current: ReaderPositionMarkSchema,
  furthest: ReaderPositionMarkSchema.nullable(),
  current_client_at: z.string(),
  updated_at: z.string(),
  /** Increases with every stored change; a client keeps the reply with the highest one, whatever order replies arrive in. */
  revision: z.number().int().min(0),
}).strict();
export type ReaderPosition = z.infer<typeof ReaderPositionSchema>;
export const ReaderPositionResultSchema = z.object({ position: ReaderPositionSchema.nullable(), accepted: z.boolean(), reason: z.literal('stale_document').optional() }).strict();
export type ReaderPositionResult = z.infer<typeof ReaderPositionResultSchema>;

/** A person's Reader appearance, kept in their user settings (all Spaces, all devices). */
export const ReaderAppearanceSchema = z.object({
  font_size: z.number().int().min(14).max(26).nullable().default(null),
  line_height: z.enum(['compact', 'normal', 'relaxed']).default('normal'),
  width: z.enum(['narrow', 'medium', 'wide', 'full']).default('full'),
  font: z.enum(['sans', 'serif']).default('sans'),
  theme: z.enum(['app', 'light', 'sepia', 'dark']).default('app'),
}).strict();
export type ReaderAppearance = z.infer<typeof ReaderAppearanceSchema>;


/** Replace a quote on the version shown, without overwriting another range edit. */
export const ReaderAnnotationRangeUpdateSchema = z.object({
  expected_quote_text: z.string().min(1).max(200000),
  expected_anchor_json: z.record(z.string(), z.unknown()),
  content_hash: z.string().min(1).max(128),
  structure_hash: z.string().min(1).max(128),
  quote_text: z.string().min(1).max(200000),
  anchor_json: z.object({
    schema_version: z.literal(1), normalizer: z.literal("plain_text_v1"),
    quote_text: z.string().min(1).max(200000),
    text_range: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), unit: z.literal("utf16") }).strict(),
    before_context: z.string().max(10000), after_context: z.string().max(10000),
    content_hash: z.string().min(1).max(128), structure_hash: z.string().min(1).max(128),
    document_ref: z.object({ document_type: ReaderDocumentTypeSchema, document_id: z.string().min(1) }).strict(),
    tiptap_range: z.object({ from: z.number().int().nonnegative(), to: z.number().int().positive() }).strict().refine(range => range.to > range.from).optional(),
    block_ref: z.object({ index: z.number().int().nonnegative(), node_type: z.string().min(1), from: z.number().int().nonnegative(), to: z.number().int().positive() }).strict().optional(),
  }).strict(),
}).strict().refine(input => input.anchor_json.quote_text === input.quote_text
  && input.anchor_json.text_range.end >= input.anchor_json.text_range.start
  && input.anchor_json.content_hash === input.content_hash && input.anchor_json.structure_hash === input.structure_hash,
  { message: "Replacement anchor must match the quote and document version" });
export type ReaderAnnotationRangeUpdate = z.infer<typeof ReaderAnnotationRangeUpdateSchema>;

export const ReaderDocumentNoteCreateSchema = z.object({ title: z.string().trim().min(1).max(200).optional() }).strict();
export const ReaderDocumentNoteResponseSchema = z.object({ note: z.object({ id: z.string().min(1), space_id: z.string().min(1), status: z.enum(['active','archived','deleted']) }).strict().nullable() }).strict();
export type ReaderDocumentNoteResponse = z.infer<typeof ReaderDocumentNoteResponseSchema>;

/** R1: body and derived analysis are distinct immutable document identities.
 * No automatic collection/generation is implied by this read-only projection. */
export const ProjectReadingRecordSchema = z.object({
  snapshot_id:z.string().min(1).max(64), artifact_id:z.string().min(1).max(64), captured_at:z.string().datetime({offset:true}),
  role:z.enum(['original','analysis','legacy_analysis','unknown']),
  origin_run_id:z.string().min(1).max(64).nullable(), original_snapshot_id:z.string().min(1).max(64).nullable(),
  format:z.enum(['source_text','agent_summary','undeclared']),
}).strict();
export const ProjectReadingRecordsSchema = z.object({
  original:ProjectReadingRecordSchema.nullable(),
  original_availability:z.enum(['retained','not_retained','unknown']),
  items:z.array(ProjectReadingRecordSchema).max(25),next_offset:z.number().int().nonnegative().max(10000).nullable(),truncated:z.boolean(),
}).strict();
export type ProjectReadingRecords = z.infer<typeof ProjectReadingRecordsSchema>;
export const PROJECT_READING_RECORD_LIMITS = Object.freeze({page:25,maxOffset:10000,bodyCharacters:200000,dependencies:16});
