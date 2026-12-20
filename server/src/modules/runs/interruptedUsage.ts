import { CanonicalUsageSchema, type CanonicalUsage, type RunAdapterResultEnvelope } from "@rainver/protocol";
import { serializeCalls, type Queryable } from "../routeUtils/common.js";

type Attempt = { spaceId: string; runId: string; number: number };
export type UsageCheckpoint = { launchId: string; installation: string; usage: CanonicalUsage };

/** A cumulative, numeric receipt on the adapter step. Normal completion
 * still meters the final per-model result exclusively. Fence late callbacks
 * against the launch as well as the attempt (a park may rebind a launch). */
export function usageCheckpointSink(db: Queryable, attempt: Attempt) {
  return serializeCalls(async ({ launchId, installation, usage }: UsageCheckpoint) => {
    await db.query(
      `UPDATE run_steps s SET metadata_json=coalesce(s.metadata_json,'{}'::jsonb) ||
          jsonb_build_object('usage_checkpoint',jsonb_build_object(
            'launch',md5(a.launch_id),'installation',$5::text,'usage',$6::jsonb)),updated_at=now()
         FROM run_attempts a
        WHERE a.space_id=$1 AND a.run_id=$2 AND a.attempt_number=$3 AND a.launch_id=$4
          AND s.space_id=a.space_id AND s.run_id=a.run_id AND s.attempt_number=a.attempt_number
          AND s.step_type='adapter_started' AND s.status='running'`,
      [attempt.spaceId, attempt.runId, attempt.number, launchId, installation, JSON.stringify(CanonicalUsageSchema.parse(usage))],
    );
  });
}

/** Only the execution-lock holder after confirmed exit may use this
 * fallback. A partial receipt never supplements a normally metered attempt. */
export async function interruptedUsage(db: Queryable, attempt: Attempt) {
  const row = (await db.query<{ id: string; installation: string | null; usage: unknown; recorded: boolean }>(
    `SELECT a.id, cp->>'installation' AS installation, cp->'usage' AS usage,
            EXISTS (SELECT 1 FROM token_usage_events u
              WHERE u.space_id=a.space_id AND u.run_id=a.run_id
                AND u.dimensions_json->>'run_attempt_number'=a.attempt_number::text) AS recorded
       FROM run_attempts a LEFT JOIN LATERAL (
         SELECT s.metadata_json->'usage_checkpoint' AS cp FROM run_steps s
          WHERE s.space_id=a.space_id AND s.run_id=a.run_id AND s.attempt_number=a.attempt_number
            AND s.step_type='adapter_started' AND s.metadata_json#>>'{usage_checkpoint,launch}'=md5(a.launch_id)
          ORDER BY s.step_index DESC LIMIT 1
       ) checkpoint ON true
      WHERE a.space_id=$1 AND a.run_id=$2 AND a.attempt_number=$3`, [attempt.spaceId, attempt.runId, attempt.number],
  )).rows[0];
  if (!row) return null;
  if (row.recorded) return "recorded";
  const usage = CanonicalUsageSchema.safeParse(row.usage);
  if (!usage.success || usage.data.total_tokens === undefined) return null;
  const result: RunAdapterResultEnvelope = {
    runtime_key: "claude_code", adapter_kind: "local_cli", success: false,
    output_text: "", exit_code: null, usage: usage.data,
    metadata_json: { runtime_installation: row.installation,
      cli_usage: { usage_scope: "unknown", interrupted_receipt: true } },
  };
  return { result, id: row.id };
}
