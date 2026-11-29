import { check, jsonb, pgTable, primaryKey, text, varchar } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const systemDataPackReleases = pgTable("system_data_pack_releases", {
  packId: varchar("pack_id", { length: 64 }).notNull(),
  contentVersion: varchar("content_version", { length: 64 }).notNull(),
  contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
  content: text().notNull(),
  title: text().notNull(),
  consumers: jsonb().$type<string[]>().notNull(),
}, table => [
  primaryKey({ columns: [table.packId, table.contentVersion] }),
  check("ck_system_data_pack_consumers", sql`jsonb_typeof(${table.consumers}) = 'array'`),
]);
