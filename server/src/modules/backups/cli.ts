import { parseArgs } from "node:util";
import { loadConfig } from "../../config.js";
import { BackupService } from "./service.js";

/**
 * Writes one archive and prints its path: what `ops/scripts/system/backup.sh`
 * runs in the server image.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "self-contained": { type: "boolean", default: false },
      output: { type: "string" },
      "include-logs": { type: "boolean", default: false },
    },
  });
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    // Alone in a container, a process that does not listen to a signal ignores it.
    process.on(signal, () => process.exit(code));
  }
  const config = loadConfig();
  const service = new BackupService(config, {
    backup_interval_hours: config.backupIntervalHours,
    backup_retention_count: config.backupRetentionCount,
    backup_include_logs: values["include-logs"],
  }, { warn: (message) => console.error(message) });
  console.log(await service.createBackup("manual", {
    name: "system", selfContained: values["self-contained"], output: values.output,
  }));
}

main().then(
  // Connection pools would keep the process alive.
  () => process.exit(0),
  (error: unknown) => {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);
