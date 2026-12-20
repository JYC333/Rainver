import { readFileSync } from "node:fs";

// Replay individual backfills against seeded intermediate data using the SQL that ships in 0025.
// mergedMigrationSql preserves one RESET search_path boundary per original file, including the last.
const sql = readFileSync(new URL("../../migrations/0025_information_notes_and_automation.sql", import.meta.url), "utf8");
const steps = sql.split("\n\nRESET search_path;\n");
if (steps.pop() !== "" || steps.length !== 66 - 25 + 1) throw new Error("Unexpected migration 0025 boundaries");

export function originalMigrationStep(version: 35 | 36 | 49 | 56): string {
  return steps[version - 25]!;
}
