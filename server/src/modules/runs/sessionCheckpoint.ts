import type { Queryable } from "../routeUtils/common.js";
import { objectValue } from "../routeUtils/common.js";

type Attempt = { spaceId: string; runId: string; number: number };
export type SessionCheckpoint = {
  launchId: string;
  sessionId: string;
  contextWindow: { used: number; size: number } | null;
};

/**
 * Which vendor session a live launch is in, and how full, saved on its adapter
 * step as it works (beside the usage receipt, `interruptedUsage.ts`). A launch
 * reports its session with its result, and a server restart takes that result
 * away: without this the next attempt could only start from nothing. Fenced
 * against the launch as well as the attempt. Reports can outrun the database,
 * and only the last one matters, so those arriving during a write are merged.
 */
export function sessionCheckpointSink(db: Queryable, attempt: Attempt) {
  let latest: SessionCheckpoint | null = null;
  let writing: Promise<void> | null = null;
  const drain = async () => {
    while (latest) {
      const { launchId, sessionId, contextWindow } = latest;
      latest = null;
      await db.query(
        `UPDATE run_steps s SET metadata_json=coalesce(s.metadata_json,'{}'::jsonb) ||
            jsonb_build_object('session_checkpoint',jsonb_build_object(
              'launch',md5(a.launch_id),'session_id',$5::text,'context_window',$6::jsonb)),updated_at=now()
           FROM run_attempts a
          WHERE a.space_id=$1 AND a.run_id=$2 AND a.attempt_number=$3 AND a.launch_id=$4
            AND s.space_id=a.space_id AND s.run_id=a.run_id AND s.attempt_number=a.attempt_number
            AND s.step_type='adapter_started' AND s.status='running'`,
        [attempt.spaceId, attempt.runId, attempt.number, launchId, sessionId, JSON.stringify(contextWindow)],
      ).catch(() => undefined);
    }
  };
  return (checkpoint: SessionCheckpoint): Promise<void> => {
    latest = checkpoint;
    writing ??= drain().finally(() => { writing = null; });
    return writing;
  };
}

/** The session the attempt's current launch last saved. Read by the execution-lock holder after confirmed exit. */
export async function interruptedSession(db: Queryable, attempt: Attempt): Promise<{
  session_id: string; launch_id: string; context_window: unknown;
} | null> {
  const row = (await db.query<{ launch_id: string; checkpoint: unknown }>(
    `SELECT a.launch_id, s.metadata_json->'session_checkpoint' AS checkpoint
       FROM run_attempts a JOIN run_steps s ON s.space_id=a.space_id AND s.run_id=a.run_id AND s.attempt_number=a.attempt_number
      WHERE a.space_id=$1 AND a.run_id=$2 AND a.attempt_number=$3 AND s.step_type='adapter_started'
        AND s.metadata_json#>>'{session_checkpoint,launch}'=md5(a.launch_id)
      ORDER BY s.step_index DESC LIMIT 1`, [attempt.spaceId, attempt.runId, attempt.number],
  )).rows[0];
  const checkpoint = objectValue(row?.checkpoint);
  return row && typeof checkpoint.session_id === "string" && checkpoint.session_id
    ? { session_id: checkpoint.session_id, launch_id: row.launch_id, context_window: checkpoint.context_window } : null;
}
