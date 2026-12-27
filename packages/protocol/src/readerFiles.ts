import { z } from "zod";
import { storable, storedText } from "./storedText.js";

/*
 * What people keep for one version of a PDF: marks on its pages, with comments,
 * and how far each has read. Rectangles and points are absolute, unrotated PDF
 * user space in raw units, y up. Text offsets are UTF-16 units of the page text.
 */

const id = z.string().min(1).max(64);
const LARGEST = 1_000_000, LAST_OFFSET = 100_000_000;
const coordinate = z.number().finite().min(-LARGEST).max(LARGEST);
const offset = z.number().int().min(0).max(LAST_OFFSET);
/** Zero-based. */
const pageIndex = z.number().int().min(0).max(99_999);

/** `[x1, y1, x2, y2]` */
export const PdfRectSchema = z.tuple([coordinate, coordinate, coordinate, coordinate]);
export type PdfRect = z.infer<typeof PdfRectSchema>;

/**
 * Where an annotation is in a PDF. Which fields a `target` has, and how they
 * agree with each other, the server checks and names (`anchor_invalid`).
 */
export const PdfAnchorSchema = z.object({
  format: z.literal("pdf_anchor"),
  schema_version: z.literal(1),
  target: z.enum(["text", "area", "page"]),
  parts: z.array(z.object({
    page_index: pageIndex,
    /** Shown and cited; the page is known by its index. */
    page_label: storedText(64).nullable(),
    page_box: z.object({
      view: PdfRectSchema,
      rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
      user_unit: z.number().positive().max(75_000),
    }).strict(),
    /** One for each line, in text order. */
    rects: z.array(PdfRectSchema).max(500),
    text_range: z.object({ start: offset, end: offset }).strict().nullable(),
    /** For an area: where the text beside it starts. */
    near_offset: offset.nullable(),
  }).strict()).min(1).max(2),
  quote: z.object({ exact: storedText(20_000), prefix: storedText(80), suffix: storedText(80) }).strict().nullable(),
  text_source: z.object({
    engine: z.literal("pdfjs"), version: storable(z.string().min(1).max(32)), normalizer: z.literal("pdf_page_text_v1"),
  }).strict().nullable(),
}).strict();
export type PdfAnchor = z.infer<typeof PdfAnchorSchema>;

export const READER_FILE_COLORS = ["yellow", "red", "green", "blue", "purple"] as const;
export const ReaderFileColorSchema = z.enum(READER_FILE_COLORS);
export const ReaderFileAnnotationTypeSchema = z.enum(["highlight", "area", "bookmark"]);

/** Always private at first. `comment` is written with the annotation or not at all; a bookmark has none. */
export const ReaderFileAnnotationCreateSchema = z.object({
  document_type: z.literal("file_version"),
  document_id: id,
  annotation_type: ReaderFileAnnotationTypeSchema,
  anchor: PdfAnchorSchema,
  color: ReaderFileColorSchema.optional(),
  label: storedText(128).optional(),
  comment: z.object({ body: storable(z.string().trim().min(1)) }).strict().optional(),
}).strict();
export type ReaderFileAnnotationCreate = z.infer<typeof ReaderFileAnnotationCreateSchema>;

/** Whose words these are: written by the person, or by a model on the person's request. The person is the author of both and answers for them. */
export const ReaderOriginSchema = z.enum(["person", "agent"]);
export type ReaderOrigin = z.infer<typeof ReaderOriginSchema>;

/** Units of the quote that a list row carries. */
export const READER_FILE_LIST_QUOTE = 300;
export const READER_FILE_ANNOTATION_PAGE = Object.freeze({ default: 200, max: 500 });

export const ReaderFileAnnotationSchema = z.object({
  id, revision: z.number().int().min(0), annotation_type: ReaderFileAnnotationTypeSchema,
  color: ReaderFileColorSchema, label: z.string().nullable(),
  parts: z.array(z.object({ page_index: pageIndex, page_label: z.string().nullable(), rects: z.array(PdfRectSchema) }).strict()),
  /** Its place on its first page. With the page before and the id after, this is the order of the list. */
  order: z.tuple([z.number().int(), z.number().int()]),
  /** To read, not the page text itself; empty for an area and a bookmark. */
  quote: z.string(), quote_truncated: z.boolean(),
  /** Whether the Project of the file sees it too. */
  shared: z.boolean(), is_mine: z.boolean(),
  author: z.object({ user_id: id, display_name: z.string() }).strict(), origin: ReaderOriginSchema,
  comments: z.object({ count: z.number().int().min(0), open: z.boolean() }).strict(),
  created_at: z.string(), updated_at: z.string(),
}).strict();
export type ReaderFileAnnotation = z.infer<typeof ReaderFileAnnotationSchema>;

export const ReaderFileAnnotationDetailSchema = ReaderFileAnnotationSchema.extend({ anchor: PdfAnchorSchema, quote_text: z.string() }).strict();
export type ReaderFileAnnotationDetail = z.infer<typeof ReaderFileAnnotationDetailSchema>;

/** In the order of the pages. `summary` comes with the first page of the list only. */
export const ReaderFileAnnotationPageSchema = z.object({
  document: z.object({
    file_id: id, version_id: id, ordinal: z.number().int().min(1), is_latest: z.boolean(),
    /** Opens this version; add parameters with `URL`, for it has some already. */
    open_path: z.string(), can_share: z.boolean(),
  }).strict(),
  items: z.array(ReaderFileAnnotationSchema),
  next_cursor: z.string().nullable(),
  summary: z.object({
    /** All of this version that the person may read in full. */
    total: z.number().int().min(0),
    /** Those they may only know of. */
    withheld_count: z.number().int().min(0),
    other_versions: z.array(z.object({
      version_id: id, ordinal: z.number().int().min(1), open_path: z.string(), count: z.number().int().min(1),
    }).strict()),
  }).strict().nullable(),
}).strict();
export type ReaderFileAnnotationPage = z.infer<typeof ReaderFileAnnotationPageSchema>;

/** The point at the top left of the window, and the fraction of the file read. */
export const PdfPlaceSchema = z.object({ page_index: pageIndex, x: coordinate, y: coordinate, progress: z.number().min(0).max(1) }).strict();
export type PdfPlace = z.infer<typeof PdfPlaceSchema>;

/** One report of where the person is. Its rules are those of `ReaderPositionWriteSchema`; a version never changes, so it names no hashes. */
export const ReaderFilePositionWriteSchema = z.object({
  current: PdfPlaceSchema,
  dwelled: z.boolean().default(false),
  reset_furthest: z.boolean().default(false),
  client_at: z.string().datetime({ offset: true }),
}).strict();
export type ReaderFilePositionWrite = z.input<typeof ReaderFilePositionWriteSchema>;

export const ReaderFilePositionSchema = z.object({
  position: z.object({ current: PdfPlaceSchema, furthest: PdfPlaceSchema.nullable(), updated_at: z.string(), revision: z.number().int().min(0) }).strict().nullable(),
  /** Without a place in this version: that in the newest earlier version with one. */
  earlier: z.object({ version_id: id, page_index: pageIndex }).strict().nullable(),
}).strict();
export type ReaderFilePosition = z.infer<typeof ReaderFilePositionSchema>;

/** An annotation as an Agent gets it: only one whose quote the server found in the PDF itself. */
export const AgentAnnotationSchema = z.object({
  annotation_id: id, kind: z.string(),
  /** Counted from 1, as in the file. */
  page: z.number().int().min(1), page_label: z.string().nullable(),
  quote: z.string(), quote_truncated: z.boolean(), label: z.string().nullable(), color: z.string().nullable(),
  shared: z.boolean(), author: z.string(), origin: ReaderOriginSchema,
  comments: z.array(z.object({ text: z.string(), author: z.string(), origin: ReaderOriginSchema, created_at: z.string() }).strict()),
  comment_count: z.number().int().min(0), created_at: z.string(),
}).strict();
export type AgentAnnotation = z.infer<typeof AgentAnnotationSchema>;
