import { check, foreignKey, index, integer, pgTable, timestamp, uniqueIndex, varchar, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { notes } from "./knowledge.js";
import { artifacts, files, sourceItems } from "./coreSchemaTables.js";
import { spaces } from "./spaces.js";

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

/** The object that shows a file. `first_ordinal` is the version the use was made from; earlier ones stay hidden. */
export const fileUses = pgTable("file_uses", {
  id: varchar({ length: 36 }).primaryKey().notNull(),
  spaceId: varchar("space_id", { length: 36 }).notNull(),
  fileId: varchar("file_id", { length: 36 }).notNull(),
  useKind: varchar("use_kind", { length: 32 }).notNull(),
  sourceItemId: varchar("source_item_id", { length: 36 }),
  artifactId: varchar("artifact_id", { length: 36 }),
  noteId: varchar("note_id", { length: 36 }),
  noteReferencedAt: at("note_referenced_at"),
  firstOrdinal: integer("first_ordinal").notNull(),
  addedByUserId: varchar("added_by_user_id", { length: 36 }),
  createdAt: at("created_at").notNull(),
  removedAt: at("removed_at"),
  removedByUserId: varchar("removed_by_user_id", { length: 36 }),
}, (table): PgTableExtraConfigValue[] => [
  uniqueIndex("uq_file_uses_active_source_item").on(table.sourceItemId).where(sql`removed_at IS NULL`),
  uniqueIndex("uq_file_uses_active_artifact").on(table.artifactId).where(sql`removed_at IS NULL`),
  index("ix_file_uses_note").on(table.noteId).where(sql`use_kind = 'note_attachment' AND removed_at IS NULL`),
  index("ix_file_uses_active_file").on(table.fileId).where(sql`removed_at IS NULL`),
  foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_uses_space_fkey" }),
  foreignKey({ columns: [table.fileId, table.spaceId], foreignColumns: [files.id, files.spaceId], name: "file_uses_file_fkey" }),
  foreignKey({ columns: [table.sourceItemId, table.spaceId], foreignColumns: [sourceItems.id, sourceItems.spaceId], name: "file_uses_source_item_fkey" }),
  foreignKey({ columns: [table.noteId, table.spaceId], foreignColumns: [notes.objectId, notes.spaceId], name: "file_uses_note_fkey" }).onDelete("cascade"),
  foreignKey({ columns: [table.artifactId, table.spaceId], foreignColumns: [artifacts.id, artifacts.spaceId], name: "file_uses_artifact_fkey" }),
  foreignKey({ columns: [table.addedByUserId], foreignColumns: [users.id], name: "file_uses_added_by_fkey" }),
  foreignKey({ columns: [table.removedByUserId], foreignColumns: [users.id], name: "file_uses_removed_by_fkey" }),
  check("ck_file_uses_endpoint", sql`(use_kind = 'source_item' AND source_item_id IS NOT NULL AND artifact_id IS NULL AND note_id IS NULL) OR (use_kind = 'project_document' AND artifact_id IS NOT NULL AND source_item_id IS NULL AND note_id IS NULL) OR (use_kind = 'note_attachment' AND note_id IS NOT NULL AND source_item_id IS NULL AND artifact_id IS NULL)`),
  check("ck_file_uses_first_ordinal", sql`first_ordinal >= 1`),
]);
