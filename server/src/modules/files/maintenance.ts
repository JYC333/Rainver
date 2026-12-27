import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { personalReceiptSpace } from "../access/personalSpace.js";
import { OperationalAlertService } from "../notifications/operationalAlerts.js";
import { throwIfAnyFailed, type ScheduledTask } from "../scheduler/registry.js";
import { recycleAbandonedNoteFiles } from "./noteUses.js";
import { requestMissingCovers } from "./covers.js";
import { bucketsNow, expireIngests, purgeDueFiles, releaseUnusedContents, removeEndedIngests, sweepObjects } from "./removals.js";
import { SCRUB_LIMITS, scrubContents } from "./scrub.js";

interface MaintenanceLog extends AlertLog {
  info(message: string): void;
}

interface AlertLog {
  warn(message: string): void;
}

const UNAVAILABLE = "file_store_unavailable";
const UNNAMED = "file_store_unnamed_objects";
const UNNAMED_REMOVED = "file_store_unnamed_removed";
const LOSSES = "file_store_losses";
const COVERS = "file_store_covers";

/**
 * What only the instance admin can put right goes to their own Inbox, in their
 * Personal Space, and to the log. It names counts and storage, never a file.
 */
export class StorageAlerts {
  constructor(private readonly config: ServerConfig, private readonly pool: Pool, private readonly log?: AlertLog) {}

  private async admin(): Promise<{ spaceId: string; userId: string } | null> {
    if (!this.config.instanceAdminEmail) return null;
    const row = (await this.pool.query<{ id: string }>(
      "SELECT id FROM users WHERE email = lower(btrim($1)) AND status = 'active'", [this.config.instanceAdminEmail])).rows[0];
    return row ? { userId: row.id, spaceId: await personalReceiptSpace(this.pool, row.id) } : null;
  }

  /**
   * An `event` is always announced. A `state` that goes on is announced again only when what it says has changed, and
   * afresh once its notice was archived: by `clear`, or by the admin while the state still goes on. One they only
   * marked as reviewed stays quiet.
   */
  async raise(code: string, title: string, message: string, what: "state" | "event" = "state"): Promise<void> {
    this.log?.warn(`[files] ${code}: ${message}`);
    const admin = await this.admin();
    if (!admin) return;
    const alerts = new OperationalAlertService(this.pool);
    const goesOn = what === "state" && (await alerts.liveDedupeKeys(admin.spaceId, code)).includes(code);
    await alerts.emit({ kind: "file_storage", ...admin, title, message, dedupeKey: code, payload: { code }, resurface: goesOn ? "changed" : "always" });
  }

  async clear(code: string): Promise<void> {
    const admin = await this.admin();
    if (admin) await new OperationalAlertService(this.pool).clear(admin.spaceId, code);
  }
}

/** Says when storage that holds files is not mounted, and takes it back once it is. */
async function reportStorage(config: ServerConfig, pool: Pool, alerts: StorageAlerts): Promise<void> {
  const { missing } = await bucketsNow(config, pool);
  if (!missing.length) return alerts.clear(UNAVAILABLE);
  const places = missing.map((bucket) => bucket === "files" ? "the file storage (storage/files)" : "the Artifact storage");
  await alerts.raise(UNAVAILABLE, "File storage is not available",
    `The server does not find ${places.join(" and ")}. Files there cannot be opened or added, and nothing is cleaned up or checked until the storage is mounted again. No record of a file was changed.`);
}

async function sweep(config: ServerConfig, pool: Pool, alerts: StorageAlerts, log?: MaintenanceLog): Promise<void> {
  await reportStorage(config, pool, alerts);
  await releaseUnusedContents(pool);
  const { removed, kept, unnamed, unnamedRemoved, failures } = await sweepObjects(config, pool);
  if (removed) log?.info(`[scheduler] file_object_sweep removed ${removed} object(s)`);
  if (kept) log?.warn(`[scheduler] file_object_sweep kept ${kept} object(s) that turned out to be needed`);
  if (unnamed && unnamed.unnamed > 0 && !unnamed.removable.length) {
    await alerts.raise(UNNAMED, "File storage holds objects that no file uses",
      `${unnamed.unnamed} objects in storage/files belong to no file, too many to be leftovers. That is what a database restored without its files looks like, so none was removed. Check whether the database is the current one; if it is, the objects can be deleted by hand.`);
  } else if (unnamed) await alerts.clear(UNNAMED);
  if (unnamedRemoved) {
    await alerts.raise(UNNAMED_REMOVED, "Leftover objects were removed from the file storage",
      `${unnamedRemoved} object(s) in storage/files that belonged to no file were removed. Only a crash leaves such objects.`, "event");
  }
  throwIfAnyFailed(failures, "Removing stored objects");
}

async function scrub(config: ServerConfig, pool: Pool, alerts: StorageAlerts, log?: MaintenanceLog): Promise<void> {
  await reportStorage(config, pool, alerts);
  const { checked, losses, stopped, returned, manyCoversLost, failures } = await scrubContents(config, pool);
  if (returned) log?.info(`[scheduler] file_integrity_scrub found ${returned} lost object(s) again`);
  if (stopped) {
    await alerts.raise(LOSSES, "Many stored files cannot be read",
      `The integrity check stopped because more than ${SCRUB_LIMITS.losses} stored objects are missing or damaged. Nothing was recorded. Check the disk behind the storage, or restore the files from a backup.`);
  } else if (losses) {
    await alerts.raise(LOSSES, "Stored files are lost or damaged",
      `The integrity check found ${losses} stored object(s) missing or damaged. Adding the same file again repairs it, as does restoring it from a backup.`, "event");
  } else if (checked && !(await lostCopies(pool))) await alerts.clear(LOSSES);
  if (manyCoversLost) {
    await alerts.raise(COVERS, "Many cover pictures are missing",
      `More than ${SCRUB_LIMITS.losses} cover pictures are missing from storage/files. No file is lost. Each integrity check asks for ${SCRUB_LIMITS.losses} of them again. Check the disk behind the storage if they were not lost by restoring a backup.`);
  } else if (manyCoversLost === false) await alerts.clear(COVERS);
  throwIfAnyFailed(failures, "Checking stored objects");
}

const lostCopies = async (pool: Pool) => (await pool.query("SELECT 1 FROM file_blob_locations WHERE state IN ('missing', 'damaged') LIMIT 1")).rows.length > 0;

/** The file store's scheduled work. Each task may be cut off anywhere and repeated. */
export function fileMaintenanceTasks(config: ServerConfig, pool: Pool, log?: MaintenanceLog): ScheduledTask[] {
  const alerts = new StorageAlerts(config, pool, log);
  return [
    {
      name: "file_ingest_expiry", intervalSeconds: 300, runOnStart: false,
      run: async () => {
        await reportStorage(config, pool, alerts);
        const { expired, failures } = await expireIngests(pool), objects = await removeEndedIngests(config, pool);
        if (expired + objects.removed) log?.info(`[scheduler] file_ingest_expiry ended ${expired} upload(s) or download(s) and removed ${objects.removed} object(s)`);
        throwIfAnyFailed([...failures, ...objects.failures], "Ending uploads and downloads");
      },
    },
    {
      name: "file_recycle_bin_purge", intervalSeconds: 3600, runOnStart: false,
      run: async () => {
        await recycleAbandonedNoteFiles(pool);
        const { purged, failures } = await purgeDueFiles(pool);
        if (purged) log?.info(`[scheduler] file_recycle_bin_purge purged ${purged} file(s)`);
        throwIfAnyFailed(failures, "Purging files of the recycle bin");
      },
    },
    { name: "file_covers", intervalSeconds: 3600, runOnStart: true, run: () => requestMissingCovers(pool) },
    { name: "file_object_sweep", intervalSeconds: 3600, runOnStart: false, run: () => sweep(config, pool, alerts, log) },
    { name: "file_integrity_scrub", intervalSeconds: 3600, runOnStart: false, timeoutSeconds: 3600, run: () => scrub(config, pool, alerts, log) },
  ];
}
