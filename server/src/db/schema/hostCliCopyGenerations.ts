import { pgTable, foreignKey, primaryKey, varchar, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { hosts } from "./hosts.js";

/**
 * The control plane's own lifecycle marker for one CLI copy a Host reports
 * (`host_id` + runtime + `own`/`managed:<version>`). A row is written when a
 * complete Host report shows the copy that the previous report did not, and
 * deleted when a report drops it; a copy reported since registration has no
 * row. Records that name a copy (API plan links, `providers/planUsage/links.ts`)
 * keep the generation they were made against, so a copy that disappeared and
 * came back under the same id is a new copy to them. Never sent to the Host.
 */
export const hostCliCopyGenerations = pgTable("host_cli_copy_generations", {
	hostId: varchar("host_id", { length: 36 }).notNull(),
	runtimeKey: varchar("runtime_key", { length: 64 }).notNull(),
	installation: varchar({ length: 64 }).notNull(),
	generation: varchar({ length: 36 }).notNull(),
	appearedAt: timestamp("appeared_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.hostId, table.runtimeKey, table.installation], name: "host_cli_copy_generations_pkey" }),
	foreignKey({
			columns: [table.hostId],
			foreignColumns: [hosts.id],
			name: "host_cli_copy_generations_host_id_fkey"
		}).onDelete("cascade"),
]);
