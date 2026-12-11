import { createHash } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";

/**
 * The artifact rows `recordOutputArtifacts` wrote for a Run's output
 * directory, identified by the uploader's own metadata (`source_filename` and
 * `launch_id`; no other writer sets `source_filename`). Never by
 * `artifact_type`: `applyRunArtifactDeclarations` retypes a delivered file to
 * the type its Run declared, and the file is still that Run's output — for a
 * `/__run_output__/` preview and for a replayed upload alike.
 */
export const HOST_RUN_OUTPUT_ROW =
  "metadata_json->>'source_filename' IS NOT NULL AND metadata_json->>'launch_id' IS NOT NULL";

/**
 * What one launch's output upload carried, kept on the Run as
 * `output_json.output_delivery` (and through finalization). A preview of a
 * name that is not among the files tells apart three cases without guessing:
 * not uploaded yet, not included in this delivery, and refused.
 */
export interface RunOutputDelivery {
  launch_id: string;
  files: string[];
  skipped: string[];
  delivered_at: string;
}

export async function recordOutputDelivery(
  tx: Queryable,
  run: { id: string; space_id: string },
  launchId: string,
  files: readonly string[],
  skipped: readonly string[],
): Promise<void> {
  const delivery: RunOutputDelivery = {
    launch_id: launchId,
    files: [...files],
    skipped: [...skipped],
    delivered_at: new Date().toISOString(),
  };
  await tx.query(
    `UPDATE runs
        SET output_json = jsonb_set(
              CASE WHEN jsonb_typeof(output_json) = 'object' THEN output_json ELSE '{}'::jsonb END,
              '{output_delivery}', $3::jsonb, true),
            updated_at = now()
      WHERE space_id = $1 AND id = $2`,
    [run.space_id, run.id, JSON.stringify(delivery)],
  );
}

export function readOutputDelivery(outputJson: unknown): RunOutputDelivery | null {
  if (!outputJson || typeof outputJson !== "object" || Array.isArray(outputJson)) return null;
  const value = (outputJson as Record<string, unknown>).output_delivery;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const names = (field: unknown) => Array.isArray(field) ? field.filter((name): name is string => typeof name === "string") : [];
  if (typeof record.launch_id !== "string") return null;
  return {
    launch_id: record.launch_id,
    files: names(record.files),
    skipped: names(record.skipped),
    delivered_at: typeof record.delivered_at === "string" ? record.delivered_at : "",
  };
}

/**
 * What a reader is told identifies a launch: an opaque digest, never the
 * launch nonce an upload authorizes with. `hostOutputRefSql` is the same
 * value computed by PostgreSQL from a `launch_id` expression.
 */
export function outputRef(launchId: string): string {
  return createHash("sha256").update(launchId, "utf8").digest("hex").slice(0, 32);
}
export const hostOutputRefSql = (launchIdExpression: string) =>
  `left(encode(sha256(convert_to(${launchIdExpression}, 'UTF8')), 'hex'), 32)`;

/**
 * An attempt still able to produce outputs: running, asked to stop but not yet
 * reported, or parked live. A live park (waiting for a dependency, or for an
 * approval it asked for while running) is still the current launch: its
 * process ends its turn after the park and delivers then, and a resume
 * relaunches under a new nonce only after that launch's exit is confirmed
 * (`bindHostAttemptLaunch`). A supervisor review is not a live park: it holds
 * an attempt that had already ended (failed, degraded, orphaned), keeps its
 * `ended_at` and records `held_from_status`; that launch's outputs stay closed.
 * The upload gate (`PgHostRepository`) and what a reader is told about a
 * missing file (`pending` versus missing) use this one rule.
 */
const LIVE_ATTEMPT_STATUSES = new Set(["queued", "running", "cancelling"]);
const PARKED_ATTEMPT_STATUSES = new Set(["waiting_for_dependency", "waiting_for_review"]);
export function attemptAcceptsOutputs(status: string, ended: boolean): boolean {
  if (ended) return false;
  return LIVE_ATTEMPT_STATUSES.has(status) || PARKED_ATTEMPT_STATUSES.has(status);
}
/** `ended` for `attemptAcceptsOutputs`, over a `run_attempts` alias. */
export const attemptEndedSql = (alias: string) =>
  `(${alias}.ended_at IS NOT NULL OR COALESCE(${alias}.error_json ? 'held_from_status', false))`;

/** The Run's current launch and whether it can still upload outputs. */
export async function currentOutputLaunch(db: Queryable, spaceId: string, runId: string): Promise<{ launch_id: string | null; open: boolean } | null> {
  const { rows: [row] } = await db.query<{ launch_id: string | null; status: string; ended: boolean }>(
    `SELECT a.launch_id, a.status, ${attemptEndedSql("a")} AS ended FROM run_attempts a
      WHERE a.space_id = $1 AND a.run_id = $2 ORDER BY a.attempt_number DESC LIMIT 1`,
    [spaceId, runId],
  );
  return row ? { launch_id: row.launch_id, open: attemptAcceptsOutputs(row.status, row.ended) } : null;
}

/**
 * The `output_ref` of the launch whose text a reply saved at finalization is:
 * the launch of the attempt the terminal output names (`producing_attempt`,
 * written with that output), read from the same output the reply came from,
 * so a retry that binds a newer launch in between never lends the reply its
 * launch. Kept on the message so a reply read back from history opens that
 * launch's files, not another launch's same-named file. An output written
 * before the attempt was recorded falls back to the Run's current launch,
 * unless `strict` (a reply judged by its launch) leaves it unattributed.
 */
export async function producingOutputRef(
  db: Queryable, spaceId: string, runId: string, outputJson: unknown, options: { strict?: boolean } = {},
): Promise<string | null> {
  const attempt = outputJson && typeof outputJson === "object" && !Array.isArray(outputJson)
    ? (outputJson as Record<string, unknown>).producing_attempt : undefined;
  if (Number.isInteger(attempt)) {
    const { rows: [row] } = await db.query<{ launch_id: string | null }>(
      "SELECT launch_id FROM run_attempts WHERE space_id = $1 AND run_id = $2 AND attempt_number = $3", [spaceId, runId, attempt],
    );
    return row?.launch_id ? outputRef(row.launch_id) : null;
  }
  if (options.strict) return null;
  const launch = await currentOutputLaunch(db, spaceId, runId);
  return launch?.launch_id ? outputRef(launch.launch_id) : null;
}

/**
 * An unbound historical link can use the sole recorded launch of a Run.
 * Older events did not carry the nonce, and a resume can replace it on the
 * same attempt. Multiple recorded adapter invocations also make it ambiguous.
 */
export async function legacyOutputScope(db: Queryable, spaceId: string, runId: string): Promise<{ ref: string | null; ambiguous: boolean }> {
  const { rows: [row] } = await db.query<{ launches: string[]; restarted: boolean }>(
    `WITH launches AS (
     SELECT launch_id FROM run_attempts WHERE space_id = $1 AND run_id = $2 AND launch_id IS NOT NULL
     UNION SELECT e.launch_id FROM host_thread_events e WHERE e.run_id = $2 AND e.launch_id IS NOT NULL
     UNION SELECT metadata_json->>'launch_id' FROM artifacts WHERE space_id = $1 AND run_id = $2
       AND (${HOST_RUN_OUTPUT_ROW} OR (artifact_type = 'remote_diff' AND metadata_json->>'launch_id' IS NOT NULL))
     UNION SELECT output_json->'output_delivery'->>'launch_id' FROM runs
       WHERE space_id = $1 AND id = $2 AND jsonb_typeof(output_json->'output_delivery') = 'object'
         AND output_json->'output_delivery'->>'launch_id' IS NOT NULL
     )
     SELECT ARRAY(SELECT launch_id FROM launches LIMIT 2) AS launches,
       EXISTS(SELECT 1 FROM run_steps WHERE space_id = $1 AND run_id = $2 AND step_type = 'adapter_started' OFFSET 1) AS restarted`,
    [spaceId, runId],
  );
  const launches = row?.launches ?? [];
  const ambiguous = launches.length > 1 || row?.restarted === true;
  return { ref: !ambiguous && launches[0] ? outputRef(launches[0]) : null, ambiguous };
}
