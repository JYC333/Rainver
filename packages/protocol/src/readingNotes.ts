import { z } from "zod";
import { ReaderTargetTypeSchema } from "./reader.js";
import { ReaderOriginSchema } from "./readerFiles.js";

const id = z.string().min(1).max(64);
const count = z.number().int().min(0);

/** A quote from a document in a Note. The body holds this id alone: what it stands for is read per person (`ReadingExcerpt`). */
export const READING_EXCERPT_NODE = "readingExcerpt";
export const ReadingExcerptRefSchema = z.object({ excerptId: z.string().min(1).max(36) });
/** References one Note takes. */
export const READING_EXCERPT_LIMIT = 500;

export const READING_NOTES_PAGE = { default: 20, max: 50 } as const;
export const READING_NOTE_ANNOTATION_PAGE = { default: 50, max: 100 } as const;
/** Characters of a quote or a comment in a list. */
export const READING_NOTE_LIST_TEXT = 600;

/** A document as the person can open it now, named by one of its texts or versions. */
export const ReadingNoteDocumentSchema = z.object({
  document_type: ReaderTargetTypeSchema, document_id: id, title: z.string(), open_path: z.string(),
  is_pdf: z.boolean(), annotation_count: count, comment_count: count,
  /** When it was last annotated or its note last changed. */
  last_activity_at: z.string(),
  /** The person's own note of this document, once it is written. A document without annotations is listed for its note. */
  note: z.object({ id, space_id: id }).strict().nullable(),
}).strict();
export type ReadingNoteDocument = z.infer<typeof ReadingNoteDocumentSchema>;
/** The one last annotated or written about first. A page may hold fewer than asked for and still have a next one. */
export const ReadingNoteDocumentPageSchema = z.object({ items: z.array(ReadingNoteDocumentSchema), next_cursor: z.string().nullable() }).strict();
export type ReadingNoteDocumentPage = z.infer<typeof ReadingNoteDocumentPageSchema>;

export const ReadingNoteAnnotationSchema = z.object({
  id, document_type: ReaderTargetTypeSchema, document_id: id, annotation_type: z.string(), color: z.string().nullable(), label: z.string().nullable(),
  quote: z.string(), quote_truncated: z.boolean(),
  /** Of a PDF only. */
  page_index: count.nullable(), page_label: z.string().nullable(),
  /** The version it is on, when that is not the newest one. */
  earlier_version: z.number().int().min(1).nullable(),
  shared: z.boolean(), is_mine: z.boolean(), author_name: z.string(), origin: ReaderOriginSchema,
  comments: z.object({ count, first: z.string().nullable(), first_origin: ReaderOriginSchema.nullable() }).strict(),
  /** Opens the reader at the annotation. */
  open_path: z.string(), created_at: z.string(),
}).strict();
export type ReadingNoteAnnotation = z.infer<typeof ReadingNoteAnnotationSchema>;
/** In the order of the document. */
export const ReadingNoteAnnotationPageSchema = z.object({ items: z.array(ReadingNoteAnnotationSchema), next_cursor: z.string().nullable() }).strict();
export type ReadingNoteAnnotationPage = z.infer<typeof ReadingNoteAnnotationPageSchema>;

/** One reference of a Note for the person who asks. To somebody who may not see it, it says that it is there and nothing else. */
export const ReadingExcerptSchema = z.discriminatedUnion("hidden", [
  z.object({ id, hidden: z.literal(true) }).strict(),
  z.object({
    id, hidden: z.literal(false),
    /** The type of the annotation, or `answer`: what a model said about the document, with its `question` and the pages it named. */
    annotation_type: z.string(), origin: ReaderOriginSchema, question: z.string().nullable(),
    cited_pages: z.array(z.object({ page_index: count, open_path: z.string().nullable() }).strict()),
    color: z.string().nullable(), quote_text: z.string(),
    page_index: count.nullable(), page_label: z.string().nullable(), source_title: z.string(),
    /** Shown also to readers of the Note who cannot read the original. */
    shared: z.boolean(),
    /** Converted by somebody who may not share the original: shown as text with its source. */
    plain: z.boolean(),
    /** Only while the person can read the original. */
    open_path: z.string().nullable(),
    can_share: z.boolean(),
  }).strict(),
]);
export type ReadingExcerpt = z.infer<typeof ReadingExcerptSchema>;
export const ReadingExcerptListSchema = z.object({ items: z.array(ReadingExcerptSchema) }).strict();
export type ReadingExcerptList = z.infer<typeof ReadingExcerptListSchema>;

/** Search in what a person marked and wrote. Titles and extracted text are searched in the Library itself. */
export const READER_SEARCH = { min: 2, max: 200, annotations: 20, notes: 10 } as const;
export const ReaderSearchAnnotationSchema = ReadingNoteAnnotationSchema.extend({
  document_title: z.string(),
  /** The comment that holds the words, when neither the quote nor the label does. */
  matched_comment: z.string().nullable(),
}).strict();
export type ReaderSearchAnnotation = z.infer<typeof ReaderSearchAnnotationSchema>;
export const ReaderSearchPageSchema = z.object({
  /** Newest first. */
  annotations: z.array(ReaderSearchAnnotationSchema),
  /** On the first page only. */
  notes: z.array(z.object({ id, title: z.string(), updated_at: z.string(), open_path: z.string() }).strict()),
  more_notes: z.boolean(),
  next_cursor: z.string().nullable(),
}).strict();
export type ReaderSearchPage = z.infer<typeof ReaderSearchPageSchema>;

/** PDFs whose text the search does or does not know. `none`: never taken. `no_text`: there is none in the file, as in a scan. */
export const SEARCHABLE_TEXT_PAGE = 50;
export const SearchableTextSchema = z.object({
  source_item_id: id, title: z.string(), open_path: z.string(),
  state: z.enum(["none", "queued", "running", "ready", "no_text", "failed"]),
}).strict();
export type SearchableText = z.infer<typeof SearchableTextSchema>;
export const SearchableTextPageSchema = z.object({ items: z.array(SearchableTextSchema), next_cursor: z.string().nullable() }).strict();
export type SearchableTextPage = z.infer<typeof SearchableTextPageSchema>;
