import { boolean, integer, jsonb, pgTable, primaryKey, unique, varchar } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

export const noteTypes = pgTable("note_types", {
  id: varchar({ length: 36 }).primaryKey(),
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  builtin: varchar({ length: 32 }),
  name: varchar({ length: 120 }).notNull(),
  nameZh: varchar("name_zh", { length: 120 }),
  displayMode: varchar("display_mode", { length: 16 }).default("document").notNull(),
  agentPrivate: boolean("agent_private").default(false).notNull(),
  active: boolean().default(true).notNull(),
  properties: jsonb().default([]).notNull(),
  templates: jsonb().default([]).notNull(),
  revision: integer().default(1).notNull(),
}, table => [
  unique("note_types_space_id_key").on(table.spaceId, table.id),
  unique("note_types_space_builtin_key").on(table.spaceId, table.builtin),
]);

export const savedNoteViews = pgTable("saved_note_views", {
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  name: varchar({ length: 120 }).notNull(),
  definition: jsonb().notNull(),
}, table => [primaryKey({ columns: [table.userId, table.name] })]);
