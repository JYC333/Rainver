import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
  type PgTableExtraConfigValue,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import type { TableRef } from "./_types.js";

/*
 * Shared files (ADR 0041). `modules/files` is the only writer of every table
 * here. Apart from the storage account's person, no foreign key cascades: a
 * tombstone outlives its bytes, and a delete that would orphan a file fails.
 */

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

export function defineFiles(refs: {
  projects: TableRef<"projects", "id" | "spaceId">;
  runs: TableRef<"runs", "id" | "spaceId">;
}) {
  /** One content of a Space, identified by its SHA-256 once the bytes were verified. */
  const fileBlobs = pgTable("file_blobs", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    sha256: varchar({ length: 64 }),
    byteSize: bigint("byte_size", { mode: "number" }),
    mediaType: varchar("media_type", { length: 128 }),
    verifiedAt: at("verified_at"),
    createdAt: at("created_at").notNull(),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_file_blobs_id_space").on(table.id, table.spaceId),
    uniqueIndex("uq_file_blobs_space_sha256").on(table.spaceId, table.sha256).where(sql`verified_at IS NOT NULL`),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_blobs_space_fkey" }),
    check("ck_file_blobs_sha256", sql`sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'`),
    check("ck_file_blobs_byte_size", sql`byte_size IS NULL OR byte_size >= 0`),
    check("ck_file_blobs_verified", sql`verified_at IS NULL OR (sha256 IS NOT NULL AND byte_size IS NOT NULL AND media_type IS NOT NULL)`),
  ]);

  /** Where the bytes of one content are. Only the removal of objects makes a `deleting` one `available` again (`files/removals.ts`). */
  const fileBlobLocations = pgTable("file_blob_locations", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    blobId: varchar("blob_id", { length: 36 }).notNull(),
    backend: varchar({ length: 32 }).notNull(),
    bucket: varchar({ length: 32 }).notNull(),
    objectKey: varchar("object_key", { length: 1024 }).notNull(),
    state: varchar({ length: 16 }).notNull(),
    checkedAt: at("checked_at"),
    deleteAfter: at("delete_after"),
    createdAt: at("created_at").notNull(),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_file_blob_locations_object").on(table.backend, table.bucket, table.objectKey),
    index("ix_file_blob_locations_blob").on(table.blobId, table.state),
    index("ix_file_blob_locations_check").using("btree", table.checkedAt.asc().nullsFirst()).where(sql`state <> 'deleting'`),
    index("ix_file_blob_locations_due").on(table.deleteAfter).where(sql`state = 'deleting'`),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_blob_locations_space_fkey" }),
    foreignKey({ columns: [table.blobId, table.spaceId], foreignColumns: [fileBlobs.id, fileBlobs.spaceId], name: "file_blob_locations_blob_fkey" }),
    check("ck_file_blob_locations_backend", sql`backend = 'server_local'`),
    check("ck_file_blob_locations_bucket", sql`bucket IN ('files', 'artifacts')`),
    check("ck_file_blob_locations_state", sql`state IN ('available', 'missing', 'damaged', 'deleting')`),
    check("ck_file_blob_locations_delete_after", sql`(state = 'deleting') = (delete_after IS NOT NULL)`),
    check("ck_file_blob_locations_key", sql`object_key <> '' AND object_key !~ '^/' AND object_key !~ '(^|/)\\.\\.(/|$)'`),
  ]);

  /** One file: held by exactly one person or Project. It carries no permission; its uses decide who reads it. */
  const files = pgTable("files", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    holderUserId: varchar("holder_user_id", { length: 36 }),
    projectId: varchar("project_id", { length: 36 }),
    createdByUserId: varchar("created_by_user_id", { length: 36 }),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
    trashedAt: at("trashed_at"),
    trashedByUserId: varchar("trashed_by_user_id", { length: 36 }),
    purgeAfter: at("purge_after"),
    purgedAt: at("purged_at"),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_files_id_space").on(table.id, table.spaceId),
    index("ix_files_holder").on(table.spaceId, table.holderUserId),
    index("ix_files_project").on(table.spaceId, table.projectId),
    index("ix_files_purge_due").on(table.purgeAfter).where(sql`trashed_at IS NOT NULL AND purged_at IS NULL`),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "files_space_fkey" }),
    foreignKey({ columns: [table.holderUserId], foreignColumns: [users.id], name: "files_holder_fkey" }),
    foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [refs.projects().id, refs.projects().spaceId], name: "files_project_fkey" }),
    foreignKey({ columns: [table.createdByUserId], foreignColumns: [users.id], name: "files_created_by_fkey" }),
    foreignKey({ columns: [table.trashedByUserId], foreignColumns: [users.id], name: "files_trashed_by_fkey" }),
    check("ck_files_one_holder", sql`(holder_user_id IS NULL) <> (project_id IS NULL)`),
    check("ck_files_purge_after", sql`(purge_after IS NULL) = (trashed_at IS NULL)`),
    check("ck_files_purged", sql`purged_at IS NULL OR trashed_at IS NOT NULL`),
  ]);

  /** An immutable version of a file. `blob_id` is cleared only by a purge, under the lock of its file. */
  const fileVersions = pgTable("file_versions", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    fileId: varchar("file_id", { length: 36 }).notNull(),
    ordinal: integer().notNull(),
    blobId: varchar("blob_id", { length: 36 }),
    fileName: varchar("file_name", { length: 512 }).notNull(),
    chargedUserId: varchar("charged_user_id", { length: 36 }),
    originKind: varchar("origin_kind", { length: 16 }).notNull(),
    originUri: text("origin_uri"),
    originRunId: varchar("origin_run_id", { length: 36 }),
    originVersionId: varchar("origin_version_id", { length: 36 }),
    createdByUserId: varchar("created_by_user_id", { length: 36 }),
    createdAt: at("created_at").notNull(),
    purgedAt: at("purged_at"),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_file_versions_id_space").on(table.id, table.spaceId),
    unique("uq_file_versions_ordinal").on(table.fileId, table.ordinal),
    index("ix_file_versions_blob").on(table.blobId),
    index("ix_file_versions_charged").on(table.chargedUserId).where(sql`purged_at IS NULL`),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_versions_space_fkey" }),
    foreignKey({ columns: [table.fileId, table.spaceId], foreignColumns: [files.id, files.spaceId], name: "file_versions_file_fkey" }),
    foreignKey({ columns: [table.blobId, table.spaceId], foreignColumns: [fileBlobs.id, fileBlobs.spaceId], name: "file_versions_blob_fkey" }),
    foreignKey({ columns: [table.chargedUserId], foreignColumns: [users.id], name: "file_versions_charged_fkey" }),
    foreignKey({ columns: [table.originRunId, table.spaceId], foreignColumns: [refs.runs().id, refs.runs().spaceId], name: "file_versions_origin_run_fkey" }),
    foreignKey({ columns: [table.originVersionId, table.spaceId], foreignColumns: [table.id, table.spaceId], name: "file_versions_origin_version_fkey" }),
    foreignKey({ columns: [table.createdByUserId], foreignColumns: [users.id], name: "file_versions_created_by_fkey" }),
    check("ck_file_versions_ordinal", sql`ordinal >= 1`),
    check("ck_file_versions_purged", sql`(blob_id IS NULL) = (purged_at IS NOT NULL)`),
    check("ck_file_versions_origin", sql`origin_kind IN ('upload', 'link', 'run_output', 'copy', 'existing')`),
  ]);

  /** Bytes on their way in. The reservation counts against the person's quota and the disk until the ingest ends. */
  const fileIngests = pgTable("file_ingests", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    userId: varchar("user_id", { length: 36 }),
    kind: varchar({ length: 16 }).notNull(),
    fileName: varchar("file_name", { length: 512 }).notNull(),
    declaredBytes: bigint("declared_bytes", { mode: "number" }),
    reservedBytes: bigint("reserved_bytes", { mode: "number" }).notNull(),
    receivedBytes: bigint("received_bytes", { mode: "number" }).notNull(),
    /** Where the object is: `artifacts` only for a download that an earlier build began. */
    bucket: varchar({ length: 32 }).default("files").notNull(),
    objectKey: varchar("object_key", { length: 1024 }),
    state: varchar({ length: 16 }).notNull(),
    sha256: varchar({ length: 64 }),
    mediaType: varchar("media_type", { length: 128 }),
    failureCode: varchar("failure_code", { length: 64 }),
    intentJson: jsonb("intent_json").notNull(),
    originUri: text("origin_uri"),
    originRunId: varchar("origin_run_id", { length: 36 }),
    writerLeaseId: varchar("writer_lease_id", { length: 36 }),
    writerLeaseExpiresAt: at("writer_lease_expires_at"),
    versionId: varchar("version_id", { length: 36 }),
    expiresAt: at("expires_at").notNull(),
    createdAt: at("created_at").notNull(),
    updatedAt: at("updated_at").notNull(),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_file_ingests_object_key").on(table.objectKey),
    index("ix_file_ingests_reserving").on(table.userId).where(sql`reserved_bytes > 0`),
    index("ix_file_ingests_expiry").on(table.expiresAt).where(sql`state IN ('receiving', 'verifying', 'received')`),
    index("ix_file_ingests_leftover").on(table.updatedAt).where(sql`object_key IS NOT NULL AND state IN ('committed', 'cancelled', 'failed', 'expired')`),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_ingests_space_fkey" }),
    foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "file_ingests_user_fkey" }),
    foreignKey({ columns: [table.originRunId, table.spaceId], foreignColumns: [refs.runs().id, refs.runs().spaceId], name: "file_ingests_origin_run_fkey" }),
    foreignKey({ columns: [table.versionId, table.spaceId], foreignColumns: [fileVersions.id, fileVersions.spaceId], name: "file_ingests_version_fkey" }),
    check("ck_file_ingests_kind", sql`kind IN ('upload', 'link', 'copy', 'run_output')`),
    check("ck_file_ingests_bucket", sql`bucket IN ('files', 'artifacts')`),
    check("ck_file_ingests_state", sql`state IN ('receiving', 'verifying', 'received', 'committed', 'cancelled', 'failed', 'expired')`),
    check("ck_file_ingests_declared", sql`kind <> 'upload' OR declared_bytes IS NOT NULL`),
    check("ck_file_ingests_user", sql`kind = 'link' OR user_id IS NOT NULL`),
    check("ck_file_ingests_bytes", sql`received_bytes >= 0 AND reserved_bytes >= 0 AND (state NOT IN ('receiving', 'verifying', 'received') OR received_bytes <= reserved_bytes)`),
    check("ck_file_ingests_reservation", sql`state IN ('receiving', 'verifying', 'received') OR reserved_bytes = 0`),
    check("ck_file_ingests_sha256", sql`sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'`),
  ]);

  /** Output drawn from one version, such as a cover. Never shared between versions and outside the quota. */
  const fileDerivatives = pgTable("file_derivatives", {
    id: varchar({ length: 36 }).primaryKey().notNull(),
    spaceId: varchar("space_id", { length: 36 }).notNull(),
    versionId: varchar("version_id", { length: 36 }).notNull(),
    kind: varchar({ length: 32 }).notNull(),
    spec: integer().notNull(),
    backend: varchar({ length: 32 }).notNull(),
    bucket: varchar({ length: 32 }).notNull(),
    objectKey: varchar("object_key", { length: 1024 }),
    mediaType: varchar("media_type", { length: 128 }),
    width: integer(),
    height: integer(),
    state: varchar({ length: 16 }).notNull(),
    checkedAt: at("checked_at"),
    deleteAfter: at("delete_after"),
    createdAt: at("created_at").notNull(),
  }, (table): PgTableExtraConfigValue[] => [
    unique("uq_file_derivatives_version_kind_spec").on(table.versionId, table.kind, table.spec),
    unique("uq_file_derivatives_object").on(table.backend, table.bucket, table.objectKey),
    foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "file_derivatives_space_fkey" }),
    foreignKey({ columns: [table.versionId, table.spaceId], foreignColumns: [fileVersions.id, fileVersions.spaceId], name: "file_derivatives_version_fkey" }),
    check("ck_file_derivatives_kind", sql`kind = 'pdf_cover'`),
    check("ck_file_derivatives_backend", sql`backend = 'server_local'`),
    check("ck_file_derivatives_bucket", sql`bucket = 'files'`),
    check("ck_file_derivatives_state", sql`state IN ('pending', 'ready', 'failed', 'deleting')`),
    check("ck_file_derivatives_delete_after", sql`(state = 'deleting') = (delete_after IS NOT NULL)`),
  ]);

  /** A person's quota across every Space (the B5 exception), and the row upload admission locks. Null quota = the instance default. */
  const fileStorageAccounts = pgTable("file_storage_accounts", {
    userId: varchar("user_id", { length: 36 }).primaryKey().notNull(),
    quotaBytes: bigint("quota_bytes", { mode: "number" }),
    updatedByUserId: varchar("updated_by_user_id", { length: 36 }),
    updatedAt: at("updated_at").notNull(),
  }, (table): PgTableExtraConfigValue[] => [
    foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "file_storage_accounts_user_fkey" }).onDelete("cascade"),
    foreignKey({ columns: [table.updatedByUserId], foreignColumns: [users.id], name: "file_storage_accounts_updated_by_fkey" }),
    check("ck_file_storage_accounts_quota", sql`quota_bytes IS NULL OR quota_bytes >= 0`),
  ]);

  return {
    fileBlobs,
    fileBlobLocations,
    files,
    fileVersions,
    fileIngests,
    fileDerivatives,
    fileStorageAccounts,
  };
}
