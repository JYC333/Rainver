import { pgTable, varchar, jsonb, timestamp } from "drizzle-orm/pg-core";

/**
 * One row per one-time upgrade retirement of user configuration (see the migration that writes it). Its presence is
 * the guard that makes the retirement run at most once, so a repeated or restored run never touches configuration
 * people created after the upgrade. `summary_json` holds the per-category counts the upgrade check reads.
 */
export const upgradeRetirementRuns = pgTable("upgrade_retirement_runs", {
	key: varchar({ length: 128 }).primaryKey().notNull(),
	appliedAt: timestamp("applied_at", { withTimezone: true, mode: "string" }).notNull(),
	summaryJson: jsonb("summary_json").notNull(),
});
