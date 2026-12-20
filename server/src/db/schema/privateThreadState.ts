import { pgTable, varchar, timestamp, index } from "drizzle-orm/pg-core";
import { sessions } from "./sessions.js";
import { projects } from "./projects.js";

// Owner-side navigation only. Never part of Session authority or model context.
export const privateThreadState = pgTable("private_thread_state", {
  sessionId: varchar("session_id", {length:36}).primaryKey().references(() => sessions.id, {onDelete:"cascade"}),
  sourceId: varchar("source_id", {length:36}).references(() => sessions.id, {onDelete:"set null"}),
  projectId: varchar("project_id", {length:36}).references(() => projects.id, {onDelete:"set null"}),
  previewId: varchar("preview_id", {length:36}),
  previewDigest: varchar("preview_digest", {length:64}),
  expiresAt: timestamp("expires_at", {withTimezone:true, mode:"string"}),
}, table => [
  index("private_thread_state_project").on(table.projectId),
  index("private_thread_state_source").on(table.sourceId),
]);
