import type { Queryable } from "../routeUtils/common.js";

/**
 * A coordinator woken by a person's message while the Agents it waits for keep
 * working (`modules/rooms.md`, "A message for a coordinator that is waiting").
 * It still owes its wait: this turn only reads, answers and redirects, and the
 * Run parks again on the same results when it ends.
 */
export interface ObservingWait {
  scope: string | null;
  reason: string | null;
  resume_instruction: string | null;
  depends_on_run_ids: string[];
  /** The person's messages this wake was for. */
  message_ids: string[];
}

export function observingWaitOf(run: { output_json?: unknown }): ObservingWait | null {
  const wait = record(record(run.output_json).waiting_for_results);
  if (wait.status !== "resumed" || !wait.observe || typeof wait.observe !== "object") return null;
  const dependsOn = strings(wait.depends_on_run_ids);
  if (dependsOn.length === 0) return null;
  return {
    scope: text(wait.scope), reason: text(wait.reason), resume_instruction: text(wait.resume_instruction),
    depends_on_run_ids: dependsOn, message_ids: strings(record(wait.observe).message_ids),
  };
}

/**
 * Whether the Run's Host can start it beside its working Agents: read-only by
 * namespace and without a claim on the directory they are writing. Otherwise
 * the message is delivered with the results, as before.
 */
export async function hostCanObserveWorkspace(db: Queryable, run: { runtime_profile_snapshot_json?: unknown }): Promise<boolean> {
  const hostId = text(record(run.runtime_profile_snapshot_json).execution_host_id);
  if (!hostId) return false;
  const host = (await db.query<{ kind: string; capabilities_json: unknown }>(
    `SELECT kind, capabilities_json FROM hosts WHERE id = $1`, [hostId])).rows[0];
  const readOnly = record(record(host?.capabilities_json).workspace_read_only);
  return readOnly.observe === 1 && (host?.kind === "server" || readOnly.supported === true);
}

export const OBSERVING_WORKSPACE_INSTRUCTION =
  "You were woken only to handle the person's message; the Agents you delegated to are still working in this project. This turn is read-only: do not edit files, commit, or complete or integrate a change set.";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0))] : [];
}
