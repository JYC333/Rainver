import { isContentAccessLevel, type ContentAccessLevel } from "../access/contentAccessTypes.js";
import { domainRunAccessLevel, isReadingMethodRun } from "./runAccessProjection.js";
import { selectVisibleRunRows } from "./runRecordRead.js";
import { recordValue } from "./runRepositoryHelpers.js";
import type { Queryable, RunRecord, VisibleRunRead } from "./runRepositoryTypes.js";

type RunReadCheck = (db: Queryable, run: RunRecord, userId: string) => Promise<boolean>;

export interface DomainRunReadGate {
  reading: RunReadCheck;
  theme: RunReadCheck;
  noteDraft: RunReadCheck;
}

type RunContract = Pick<RunRecord, "contract_snapshot_json" | "capability_id">;

function secondaryGate(run: RunContract): "theme" | "noteDraft" | null {
  const workflow = recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
  if (workflow.project_reading_theme) return "theme";
  if (Object.hasOwn(workflow, "plugin_note_draft") || run.capability_id === "plugin_note_draft") return "noteDraft";
  return null;
}

export function domainRunGated(run: RunContract): boolean {
  return isReadingMethodRun(run) || secondaryGate(run) !== null;
}

async function checkGate(
  gate: DomainRunReadGate | undefined,
  domain: keyof DomainRunReadGate,
  db: Queryable,
  run: RunRecord,
  userId: string,
): Promise<boolean> {
  const read = gate?.[domain];
  if (typeof read !== "function") throw new Error(`Missing ${domain} Run read authority`);
  return read(db, run, userId);
}

/** Run/Room SQL authority precedes these checks at each read entry. */
export async function domainRunReadable(
  gate: DomainRunReadGate | undefined, db: Queryable, run: RunRecord, userId: string,
): Promise<boolean> {
  if (isReadingMethodRun(run) && !await checkGate(gate, "reading", db, run, userId)) return false;
  const domain = secondaryGate(run);
  return domain === null || checkGate(gate, domain, db, run, userId);
}

export async function projectDomainRunLevel(
  gate: DomainRunReadGate | undefined, db: Queryable, run: RunRecord, userId: string, level: ContentAccessLevel,
): Promise<ContentAccessLevel | null> {
  return await domainRunReadable(gate, db, run, userId) ? domainRunAccessLevel(run, level) : null;
}

/** Keep a failing domain check local to its Run in a batch. Usage is attached by the caller. */
export async function readVisibleRunRows(
  gate: DomainRunReadGate | undefined, db: Queryable, spaceId: string, userId: string, runIds: readonly string[],
): Promise<Map<string, VisibleRunRead>> {
  const reads = new Map<string, VisibleRunRead>();
  for (const run of await selectVisibleRunRows(db, spaceId, userId, runIds)) {
    if (!isContentAccessLevel(run.effective_access_level)) continue;
    try {
      const level = await projectDomainRunLevel(gate, db, run, userId, run.effective_access_level);
      if (level) reads.set(run.id, { run: { ...run, effective_access_level: level } });
    } catch (error) {
      reads.set(run.id, { error });
    }
  }
  return reads;
}
