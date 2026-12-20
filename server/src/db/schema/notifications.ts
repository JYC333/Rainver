import type { WechatReplyModel } from "@rainver/protocol";
import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, varchar } from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { projects } from "./projects.js";
import { sessions } from "./sessions.js";
import { roomQueuedMessages } from "./roomDiscussions.js";

export const personalNotificationConnectors = pgTable("personal_notification_connectors", {
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  channel: varchar({ length: 32 }).notNull(),
  generation: varchar({ length: 36 }).notNull(),
  secretRef: text("secret_ref").notNull(),
  ready: boolean().notNull().default(false),
  roomSessionId: varchar("room_session_id", { length: 36 }).references(() => sessions.id, { onDelete: "set null" }),
  roomRouteRevision: varchar("room_route_revision", { length: 36 }),
  homeReplyModel: jsonb("home_reply_model").$type<WechatReplyModel>().notNull().default({ mode: "automatic" }),
  roomChoices: jsonb("room_choices").$type<{ sessions: string[]; receiptId: string; expiresAt: number | null } | null>(),
  roomPolledAt: timestamp("room_polled_at", { withTimezone: true, mode: "string" }),
}, t => [
  primaryKey({ columns: [t.userId, t.channel] }),
  check("ck_personal_notification_connector_channel", sql`${t.channel} = 'wechat'`),
]);

export const notificationConnectorChallenges = pgTable("notification_connector_challenges", {
  userId: varchar("user_id", { length: 36 }).primaryKey().references(() => users.id, { onDelete: "cascade" }),
  id: varchar({ length: 36 }).notNull(),
  secretRef: text("secret_ref"),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
}, t => [index("ix_notification_connector_challenges_expiry").on(t.expiresAt)]);

export const projectNotificationPreferences = pgTable("project_notification_preferences", {
  projectId: varchar("project_id", { length: 36 }).notNull(),
  spaceId: varchar("space_id", { length: 36 }).notNull(),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  wechatEnabled: boolean("wechat_enabled").notNull().default(false),
}, t => [
  primaryKey({ columns: [t.projectId, t.userId] }),
  foreignKey({ columns: [t.projectId, t.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_notification_preferences_project_fkey" }).onDelete("cascade"),
]);

export const projectNotificationDeliveries = pgTable("project_notification_deliveries", {
  id: varchar({ length: 36 }).primaryKey(),
  projectId: varchar("project_id", { length: 36 }).notNull(),
  spaceId: varchar("space_id", { length: 36 }).notNull(),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  channel: varchar({ length: 32 }).notNull(),
  eventKey: varchar("event_key", { length: 255 }).notNull(),
  connectorGeneration: varchar("connector_generation", { length: 36 }).notNull(),
  status: varchar({ length: 32 }).notNull().default("queued"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, t => [
  foreignKey({ columns: [t.projectId, t.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_notification_deliveries_project_fkey" }).onDelete("cascade"),
  unique("uq_project_notification_delivery_event").on(t.projectId, t.userId, t.channel, t.eventKey),
  check("ck_project_notification_delivery_channel", sql`${t.channel} = 'wechat'`),
  check("ck_project_notification_delivery_status", sql`${t.status} in ('queued', 'attempted', 'accepted', 'failed', 'skipped')`),
]);

export const wechatRoomInputs = pgTable("wechat_room_inputs", {
  id: varchar({ length: 36 }).primaryKey(),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  generation: varchar({ length: 36 }).notNull(),
  vendorMessageId: varchar("vendor_message_id", { length: 32 }).notNull(),
  routeRevision: varchar("route_revision", { length: 36 }).notNull(),
  queuedMessageId: varchar("queued_message_id", { length: 36 }).references(() => roomQueuedMessages.id, { onDelete: "set null" }),
  replyContextRef: text("reply_context_ref"),
  inboundTextRef: text("inbound_text_ref"),
  systemReply: text("system_reply"),
  lookupPointers: jsonb("lookup_pointers"),
  personalRunId: varchar("personal_run_id", { length: 36 }),
  nextCheckAt: timestamp("next_check_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  status: varchar({ length: 16 }).notNull().default("pending"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, t => [
  unique("uq_wechat_room_input").on(t.userId, t.generation, t.vendorMessageId),
  index("ix_wechat_room_inputs_pending").on(t.nextCheckAt, t.createdAt, t.id).where(sql`${t.status} = 'pending'`),
  check("ck_wechat_room_input_status", sql`${t.status} in ('pending', 'attempted', 'accepted', 'failed', 'skipped')`),
]);

// No extension credentials or page contents cross into connector storage.
export const browserGrants = pgTable("browser_grants", {
  id: varchar({ length: 36 }).primaryKey(),
  userId: varchar("user_id", { length: 36 }).notNull().references(() => users.id, { onDelete: "cascade" }),
  hostId: varchar("host_id", { length: 36 }).notNull(),
  agentId: varchar("agent_id", { length: 36 }).notNull(),
  taskKey: varchar("task_key", { length: 36 }).notNull(),
  settings: jsonb().notNull(),
  paused: boolean().notNull().default(false),
  controlRevision: integer("control_revision").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, t => [unique().on(t.userId,t.agentId,t.taskKey)]);
