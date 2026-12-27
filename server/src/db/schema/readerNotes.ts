import { pgTable, varchar, text, integer, boolean, timestamp, index, uniqueIndex, foreignKey, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { spaces } from "./spaces.js";
import { users } from "./auth.js";
import { spaceObjects } from "./knowledge.js";

/** Private navigational binding only; note contents/lifecycle belong to Notes.
 * Deleting a document never cascades into a person's note. A PDF's note is
 * bound to its `file` and to the Source items that show it. */
export const readerDocumentNotes = pgTable("reader_document_notes", {
  id: varchar({ length: 36 }).primaryKey().notNull(),
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  documentType: varchar("document_type", { length: 64 }).notNull(),
  documentId: varchar("document_id", { length: 36 }).notNull(),
  noteSpaceId: varchar("note_space_id", { length: 36 }).notNull(),
  noteId: varchar("note_id", { length: 36 }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
}, table => [
  uniqueIndex("ix_reader_document_notes_person_document").on(table.spaceId, table.userId, table.documentType, table.documentId),
  foreignKey({ columns: [table.noteId, table.noteSpaceId], foreignColumns: [spaceObjects.id, spaceObjects.spaceId], name: "reader_document_notes_note_space_fk" }).onDelete("cascade"),
  check("reader_document_notes_document_type", sql`${table.documentType} in ('source_item','source_snapshot','research_report','research_notebook','file')`),
]);

/**
 * What a `readingExcerpt` atom in a Note stands for: the Note's own copy of a
 * quote, which the Note body never holds. The document and the annotation have
 * no foreign keys, because the reference outlives both.
 */
export const readerNoteExcerpts = pgTable("reader_note_excerpts", {
  id: varchar({ length: 36 }).primaryKey().notNull(),
  noteId: varchar("note_id", { length: 36 }).notNull(),
  noteSpaceId: varchar("note_space_id", { length: 36 }).notNull(),
  createdByUserId: varchar("created_by_user_id", { length: 36 }).references(() => users.id, { onDelete: "set null" }),
  documentSpaceId: varchar("document_space_id", { length: 36 }).notNull(),
  documentType: varchar("document_type", { length: 32 }).notNull(),
  documentId: varchar("document_id", { length: 36 }).notNull(),
  /** Null for an answer of a model about the document, which is no annotation. */
  annotationId: varchar("annotation_id", { length: 36 }),
  annotationType: varchar("annotation_type", { length: 32 }).notNull(),
  color: varchar({ length: 32 }),
  quoteText: text("quote_text").notNull(),
  /** What the person asked, of an answer. */
  question: text(),
  /** The pages an answer cites. */
  citedPages: integer("cited_pages").array(),
  origin: varchar({ length: 16 }).default("person").notNull(),
  originRunId: varchar("origin_run_id", { length: 36 }),
  pageIndex: integer("page_index"),
  pageLabel: text("page_label"),
  sourceTitle: text("source_title").notNull(),
  /** Shown to readers of the Note who cannot read the original. */
  shared: boolean().default(false).notNull(),
  /** Converted by somebody who may not share the original. */
  plain: boolean().default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, table => [
  index("ix_reader_note_excerpts_note").on(table.noteId, table.annotationId),
  index("ix_reader_note_excerpts_created_by_user_id").on(table.createdByUserId),
  foreignKey({ columns: [table.noteId, table.noteSpaceId], foreignColumns: [spaceObjects.id, spaceObjects.spaceId], name: "reader_note_excerpts_note_space_fk" }).onDelete("cascade"),
  check("reader_note_excerpts_origin", sql`${table.origin} in ('person','agent') AND (${table.origin} = 'agent' OR ${table.originRunId} IS NULL)`),
  check("reader_note_excerpts_answer", sql`(${table.annotationType} = 'answer') = (${table.annotationId} IS NULL)`),
  check("reader_note_excerpts_document_type", sql`${table.documentType} in ('source_item','source_snapshot','research_report','research_notebook','file_version')`),
]);
