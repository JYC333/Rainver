import { pgTable, varchar, integer, jsonb, timestamp, unique, foreignKey, index, type PgTableExtraConfigValue } from 'drizzle-orm/pg-core';
import { projects } from "./coreSchemaTables.js";
import { sourceChannels } from './sourceChannels.js';
import { users } from './auth.js';
/**
 * One independent Project monitoring (ADR 0039 §3): its own active version, pause, schedule (`scheduler_tasks`
 * `project_information_monitoring` keyed by this id) and runs. A Project holds any number, identical ones too; they
 * share the Project's daily budget, its digest and their Source's synchronization. A row with no active version is a
 * first configuration still waiting for the Project owner (or one that was never approved).
 */
export const projectInformationMonitorings = pgTable('project_information_monitorings', {
  id: varchar({ length: 36 }).primaryKey().notNull(),
  spaceId: varchar('space_id', { length: 36 }).notNull(),
  projectId: varchar('project_id', { length: 36 }).notNull(),
  activeVersionId: varchar('active_version_id', { length: 36 }),
  paused: integer().default(1).notNull(),
  /** Provenance only (ADR 0039 §1): every Project writer manages it. */
  createdByUserId: varchar('created_by_user_id', { length: 36 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull()
}, (t): PgTableExtraConfigValue[] => [unique('uq_project_monitoring_identity').on(t.id, t.projectId, t.spaceId), index('ix_project_monitorings_project').on(t.spaceId, t.projectId), foreignKey({
  columns: [t.projectId, t.spaceId],
  foreignColumns: [projects.id, projects.spaceId]
}).onDelete('cascade'), foreignKey({
  columns: [t.activeVersionId, t.id, t.spaceId],
  foreignColumns: [projectInformationMonitoringVersions.id, projectInformationMonitoringVersions.monitoringId, projectInformationMonitoringVersions.spaceId],
  name: 'project_monitorings_active_version_fkey'
}), foreignKey({
  columns: [t.createdByUserId],
  foreignColumns: [users.id]
})]);
/**
 * Versions of one monitoring, numbered per monitoring. `monitoring_id` is null only for configuration retired by
 * migration 0049 (kept as history, never addressed, resumed or read as a monitoring).
 */
export const projectInformationMonitoringVersions = pgTable('project_information_monitoring_versions', {
  id: varchar({
    length: 36
  }).primaryKey().notNull(),
  spaceId: varchar('space_id', {
    length: 36
  }).notNull(),
  projectId: varchar('project_id', {
    length: 36
  }).notNull(),
  monitoringId: varchar('monitoring_id', {
    length: 36
  }),
  version: integer().notNull(),
  configJson: jsonb('config_json').notNull(),
  configHash: varchar('config_hash', {
    length: 64
  }).notNull(),
  queryFingerprint: varchar('query_fingerprint', {
    length: 128
  }).default('').notNull(),
  sourceChannelId: varchar('source_channel_id', {
    length: 36
  }).notNull(),
  backfillPlanId: varchar('backfill_plan_id', {
    length: 36
  }),
  ruleId: varchar('rule_id', {
    length: 36
  }),
  proposalId: varchar('proposal_id', {
    length: 36
  }),
  createdByUserId: varchar('created_by_user_id', {
    length: 36
  }).notNull(),
  createdAt: timestamp('created_at', {
    withTimezone: true,
    mode: 'string'
  }).notNull()
}, (t): PgTableExtraConfigValue[] => [unique('uq_project_monitoring_version').on(t.spaceId, t.monitoringId, t.version), unique('uq_project_monitoring_id_project_space').on(t.id, t.projectId, t.spaceId), unique('uq_project_monitoring_version_owner').on(t.id, t.monitoringId, t.spaceId), index('ix_project_monitoring_channel').on(t.spaceId, t.sourceChannelId), foreignKey({
  columns: [t.projectId, t.spaceId],
  foreignColumns: [projects.id, projects.spaceId]
}).onDelete('cascade'), foreignKey({
  columns: [t.monitoringId, t.projectId, t.spaceId],
  foreignColumns: [projectInformationMonitorings.id, projectInformationMonitorings.projectId, projectInformationMonitorings.spaceId],
  name: 'project_monitoring_versions_monitoring_fkey'
}).onDelete('cascade'), foreignKey({
  columns: [t.sourceChannelId, t.spaceId],
  foreignColumns: [sourceChannels.id, sourceChannels.spaceId]
}), foreignKey({
  columns: [t.createdByUserId],
  foreignColumns: [users.id]
})]);
