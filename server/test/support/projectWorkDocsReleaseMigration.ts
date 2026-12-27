import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { migrate, loadMigrations } from "../../src/db/migrator.js";
import { convertMigrationHistory } from "../../src/db/migrationConversion.js";

const migrations = resolve(import.meta.dirname, "../../migrations");
const release = "0026_project_work_docs_reading_and_execution.sql";
const originalFiles = [
  "0026_project_owned_gmail_rules.sql",
  "0027_manual_check_application_rules.sql",
  "0028_project_rules_outlive_forgotten_mailbox.sql",
  "0029_work_run_records.sql",
  "0030_gmail_run_triggers.sql",
  "0031_drop_gmail_thread_selections.sql",
  "0032_drop_retired_gmail_checks_and_upgrade_retirements.sql",
  "0033_project_work_docs.sql",
  "0034_project_work_docs_blocks.sql",
  "0035_project_work_docs_executor.sql",
  "0036_project_work_docs_agent_model.sql",
  "0037_native_cli_accounts.sql",
  "0038_project_work_docs_stages.sql",
  "0039_project_work_docs_backfill_progress.sql",
  "0040_conversation_clone_config.sql",
  "0041_conversation_live_updates.sql",
  "0042_note_references_index.sql",
  "0043_shared_file_storage.sql",
  "0044_existing_originals_join.sql",
  "0045_pdf_annotations.sql",
  "0046_reading_note_excerpts.sql",
  "0047_reader_origin.sql",
  "0048_annotation_proof.sql",
  "0049_stored_originals_without_path.sql",
  "0050_conversation_merge_checks.sql",
  "0051_note_display_mode.sql",
  "0052_note_attachment_storage.sql",
  "0053_note_attachment_references.sql",
  "0054_note_types_views_and_todos.sql",
  "0055_note_markdown_imports.sql",
  "0056_access_rule_functions.sql",
  "0057_note_folder_homes.sql",
  "0058_project_work_doc_directories.sql",
  "0059_project_work_doc_sources.sql",
  "0060_work_docs_shared_index.sql",
  "0061_work_docs_lasting_holds.sql",
] as const;

const separator = "\n\nRESET search_path;\n";
const sql = readFileSync(join(migrations, release), "utf8");
const originalSql = sql.replace(/^-- rainver:maintenance\n/, "").slice(0, -separator.length).split(separator + "\n");
if (!sql.endsWith(separator) || originalSql.length !== originalFiles.length) {
  throw new Error("Unexpected developer migration boundaries in " + release);
}

export function developerMigrationSql(file: typeof originalFiles[number]): string {
  return originalSql[originalFiles.indexOf(file)]!;
}

/** Seed the historical database immediately before one original development step. */
export async function migrateBeforeDeveloperStep(pool: Pool, file: typeof originalFiles[number]): Promise<void> {
  const prefix = mkdtempSync(join(tmpdir(), "rainver-migration-prefix-"));
  try {
    copyPublishedMigrations(prefix);
    for (const step of originalFiles.slice(0, originalFiles.indexOf(file))) {
      writeFileSync(join(prefix, step), developerMigrationSql(step));
    }
    await migrate(pool, prefix);
  } finally {
    rmSync(prefix, { recursive: true });
  }
}

/** Rehearse the real offline history conversion on the isolated test database. */
export async function convertDeveloperMigrationPrefix(pool: Pool) {
  const scratch = mkdtempSync(join(tmpdir(), "rainver-release-upgrade-"));
  try {
    const source = join(scratch, "source"), target = join(scratch, "target");
    mkdirSync(source);
    mkdirSync(target);
    copyPublishedMigrations(source);
    copyPublishedMigrations(target);
    for (const file of originalFiles) writeFileSync(join(source, file), developerMigrationSql(file));
    copyFileSync(join(migrations, release), join(target, release));
    const result = await convertMigrationHistory(pool, source, target, {
      apply: true, offline: true, backupReference: "disposable PostgreSQL test database",
    });
    await migrate(pool, migrations);
    return result;
  } finally {
    rmSync(scratch, { recursive: true });
  }
}

function copyPublishedMigrations(directory: string): void {
  for (const file of loadMigrations(migrations)) {
    if (file.version >= "0026") break;
    copyFileSync(file.path, join(directory, `${file.version}_${file.name}.sql`));
  }
}
