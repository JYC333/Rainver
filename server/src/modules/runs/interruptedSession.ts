import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import type { Queryable } from "../routeUtils/common.js";
import { runInterruption } from "./runInterruption.js";

/**
 * Give up the interrupted session: the next attempt opens a new one. It is
 * excluded from the thread, so no late report of it becomes the pointer. Call
 * in the transaction that holds the Run row (Run, then thread, as settlement).
 */
export async function dropInterruptedSession(
  db: Queryable, run: { id: string; space_id: string; host_task_thread_id?: string | null; model_override_json?: unknown },
): Promise<void> {
  const interrupted = runInterruption(run.model_override_json);
  if (!interrupted?.started_session) return;
  await db.query(
    `UPDATE runs SET model_override_json = jsonb_set(model_override_json, '{host_thread}',
        ((model_override_json->'host_thread') - 'runtime_session_launch'::text - 'interrupted'::text)
          || '{"runtime_session_id":null}'::jsonb), updated_at = now()
      WHERE space_id = $1 AND id = $2`,
    [run.space_id, run.id],
  );
  if (run.host_task_thread_id) await new PgHostThreadRepository(db).excludeVendorSession(run.host_task_thread_id, interrupted.session_id);
}
