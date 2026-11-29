import { sql } from "drizzle-orm";
import { check, date, index, pgTable, text, timestamp, varchar } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

export const calendarEvents = pgTable("calendar_events", {
  id: varchar({ length: 36 }).primaryKey(),
  spaceId: varchar("space_id", { length: 36 }).notNull().references(() => spaces.id, { onDelete: "cascade" }),
  createdByUserId: varchar("created_by_user_id", { length: 36 }).references(() => users.id, { onDelete: "set null" }),
  title: varchar({ length: 256 }).notNull(),
  description: text(),
  startDate: date("start_date"),
  endDate: date("end_date"),
  startsAt: timestamp("starts_at", { withTimezone: true, precision: 3 }),
  endsAt: timestamp("ends_at", { withTimezone: true, precision: 3 }),
  timeZone: varchar("time_zone", { length: 100 }),
  createdAt: timestamp("created_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, precision: 3 }).notNull().defaultNow(),
}, table => [
  index("ix_calendar_events_date").on(table.spaceId, table.startDate).where(sql`start_date IS NOT NULL`),
  index("ix_calendar_events_time").on(table.spaceId, table.startsAt).where(sql`starts_at IS NOT NULL`),
  check("ck_calendar_events_schedule", sql`
    (start_date IS NOT NULL AND end_date IS NOT NULL AND start_date < end_date
     AND starts_at IS NULL AND ends_at IS NULL AND time_zone IS NULL)
    OR
    (start_date IS NULL AND end_date IS NULL
     AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND starts_at < ends_at AND time_zone IS NOT NULL)
  `),
]);
