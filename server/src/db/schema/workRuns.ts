import { sql } from "drizzle-orm";
import { check, index, pgTable, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { spaces } from "./spaces.js";

/**
 * One run of one recurring work item (ADR 0040 stage 2, "first verification and history"), written by the item's own
 * domain where the run really starts and ends (`access/workRuns.ts`). Content-free: the kind, the item, the item's
 * configuration version the run used, what actually triggered it and how far it got, and its outcome from what that
 * run itself recorded — `wrote` (it wrote results), `no_match` (it checked and found nothing to write), `failed`
 * (with a fixed code), `unverified` (it ended without evidence either way). A row is never inferred from a policy
 * decision, a proposal or an older version's run. `run_key` makes recording idempotent per run.
 */
export const workRunRecords = pgTable("work_run_records", {
  id: varchar({ length: 36 }).primaryKey(),
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  category: varchar({ length: 64 }).notNull(),
  itemId: varchar("item_id", { length: 320 }).notNull(),
  configVersion: varchar("config_version", { length: 128 }).notNull(),
  triggerSource: varchar("trigger_source", { length: 32 }).notNull(),
  stage: varchar({ length: 32 }).notNull(),
  outcome: varchar({ length: 32 }),
  failureCode: varchar("failure_code", { length: 128 }),
  runKey: varchar("run_key", { length: 200 }).notNull(),
  runId: varchar("run_id", { length: 36 }),
  startedAt: timestamp("started_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
}, (t) => [
  uniqueIndex("uq_work_run_records_run").on(t.spaceId, t.category, t.itemId, t.runKey),
  index("ix_work_run_records_item").on(t.spaceId, t.category, t.itemId, t.startedAt),
  check("ck_work_run_records_trigger", sql`${t.triggerSource} IN ('scheduled','manual','push','catch_up','event')`),
  check("ck_work_run_records_stage", sql`${t.stage} IN ('started','finished')`),
  check("ck_work_run_records_outcome", sql`${t.outcome} IS NULL OR ${t.outcome} IN ('wrote','no_match','failed','unverified')`),
  check("ck_work_run_records_finished", sql`(${t.stage} = 'finished') = (${t.outcome} IS NOT NULL AND ${t.finishedAt} IS NOT NULL)`),
  check("ck_work_run_records_failure", sql`(${t.outcome} = 'failed') = (${t.failureCode} IS NOT NULL)`),
]);

/**
 * An item's open failure (ADR 0040 stage 2, failure routing): since when it has been failing, timed from the failure
 * itself — never from an alert, which a person may close — and cleared by the item's next success. `escalated_at`
 * records that the persistent failure reached the Project's lead once.
 */
export const workFailureStates = pgTable("work_failure_states", {
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  category: varchar({ length: 64 }).notNull(),
  itemId: varchar("item_id", { length: 320 }).notNull(),
  code: varchar({ length: 128 }).notNull(),
  firstFailedAt: timestamp("first_failed_at", { withTimezone: true, mode: "string" }).notNull(),
  lastFailedAt: timestamp("last_failed_at", { withTimezone: true, mode: "string" }).notNull(),
  escalatedAt: timestamp("escalated_at", { withTimezone: true, mode: "string" }),
}, (t) => [
  uniqueIndex("uq_work_failure_states_item").on(t.spaceId, t.category, t.itemId),
]);
