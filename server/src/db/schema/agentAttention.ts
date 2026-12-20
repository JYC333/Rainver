import { sql } from "drizzle-orm";
import { pgTable, primaryKey, varchar, timestamp, jsonb, boolean, integer, bigint, customType, uniqueIndex, index, check } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

/** Personal enablement time, independent of membership and immutable after creation. */
export const agentAttentionBaselines = pgTable("agent_attention_baselines", {
  userId: varchar("user_id", { length: 36 }).primaryKey().references(() => users.id, { onDelete: "cascade" }),
  enabledAt: timestamp("enabled_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
});

export const agentAttentionReadStates = pgTable("agent_attention_read_states", {
  id: varchar("id", { length: 36 }).primaryKey(),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  workKind: varchar("work_kind", { length: 32 }).notNull(),
  workSourceId: varchar("work_source_id", { length: 36 }).notNull(),
  readSubjectKind: varchar("read_subject_kind", { length: 32 }).notNull(),
  readSubjectId: varchar("read_subject_id", { length: 36 }).notNull(),
  lastReadRevisionJson: jsonb("last_read_revision_json"),
  readAt: timestamp("read_at", { withTimezone: true, mode: "string" }),
  manualUnread: boolean("manual_unread").default(false).notNull(),
  stateVersion: integer("state_version").default(0).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex("uq_agent_attention_read_subject").on(t.userId, t.spaceId, t.workKind, t.workSourceId, t.readSubjectKind, t.readSubjectId),
  index("ix_agent_attention_read_user_space").on(t.userId, t.spaceId),
  check("ck_agent_attention_work_kind", sql`work_kind IN ('task','session','agent_group','run')`),
  check("ck_agent_attention_subject_kind", sql`read_subject_kind IN ('message','run_result','authorization','run_decision','proposal','task','task_merge')`),
  check("ck_agent_attention_state_version", sql`state_version >= 0`),
  check("ck_agent_attention_revision", sql`last_read_revision_json IS NULL OR (jsonb_typeof(last_read_revision_json) = 'object' AND last_read_revision_json->>'schema_version' = '1' AND octet_length(last_read_revision_json::text) <= 2048)`),
]);

/** Each writer owns one slot in each affected Space, user, or global scope. */
export const agentAttentionSourceRevisions = pgTable("agent_attention_source_revisions", {
  scopeKey: varchar("scope_key", { length: 80 }).default("global").notNull(),
  backendSlot: integer("backend_slot").notNull(),
  transactionId: varchar("transaction_id", { length: 20 }).notNull(),
  previousTransactionId: varchar("previous_transaction_id", { length: 20 }),
  changedRunId: varchar("changed_run_id", { length: 36 }),
}, t => [primaryKey({ name: "agent_attention_source_revisions_pkey", columns: [t.scopeKey, t.backendSlot] })]);

// One replaceable, compressed current-work summary per viewer. No Run bodies or authority.
const binary = customType<{ data: Uint8Array }>({ dataType: () => "bytea" });
export const agentAttentionWorkSummaries = pgTable("agent_attention_work_summaries", {
  userId: varchar("user_id", { length: 36 }).primaryKey().references(() => users.id, { onDelete: "cascade" }),
  revision: varchar("revision", { length: 64 }).notNull(),
  readAtUs: bigint("read_at_us", { mode: "bigint" }).notNull(),
  validUntil: timestamp("valid_until", { withTimezone: true, mode: "string" }).notNull(),
  summary: binary("summary").notNull(),
});
