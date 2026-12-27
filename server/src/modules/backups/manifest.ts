/** Holds everything itself. */
export const SELF_CONTAINED_FORMAT = "rainver-backup.v1";
/** Names the files under `storage/`, whose bytes are in `objects/` beside it. */
export const INCREMENTAL_FORMAT = "rainver-backup.v2";
export const BACKUP_MANIFEST = "backup_manifest.json";
export const STORAGE_MANIFEST = "storage.manifest.jsonl";

export interface BackupManifest {
  backup_format: string;
  kind: string;
  created_at: string;
  source_root: string;
  included_paths: string[];
  excluded_paths: string[];
  db_snapshot_method: string;
  backup_interval_hours: number;
  backup_retention_count: number;
  warnings: string[];
  app_version: string | null;
  git_commit: string | null;
  schema_migration_version: string | null;
  schema_migration_checksum: string | null;
  postgres_server_version: string | null;
  pg_dump_version: string | null;
  /** Of an incremental archive: what its storage manifest says in full, so that a shortened one is noticed. */
  storage?: { files: number; bytes: number; manifest_sha256: string };
}

export function serializeManifest(manifest: BackupManifest): string {
  return JSON.stringify(manifest, null, 2);
}
