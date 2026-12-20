import type { OperationActor } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";

type Result = "recorded" | "replayed" | "unchanged" | "no_update" | "incomplete" | "conflict" | "not_eligible";
type Item = { processing_results: Record<string, string>; reason: string | null };

/** Only the owner sees these codes. Old done rows cannot prove a write. */
export function processingSummary(item: Item): { result?: Result } {
  if (item.reason === "not_eligible") return { result: "not_eligible" };
  const values = Object.values(item.processing_results);
  for (const result of ["conflict", "incomplete", "recorded", "replayed", "unchanged", "no_update"] as const) {
    if (values.includes(result)) return { result };
  }
  return {};
}

/** The host stores the package decision atomically with the fact. One outcome per
 * effect so a successful contact does not mask a failed deadline. Replaying a
 * stale revision with the correct revision replaces just that outcome. */
export async function recordApplicationDecision(db: Queryable, actor: OperationActor, raw: unknown, subject?:string) {
  const fact = raw as { source_message_id: string; application_id: string; effect: string; deadline_kind?: string; outcome: string; replayed: boolean; reason: string | null };
  const key = JSON.stringify([fact.application_id, fact.effect, subject ?? fact.deadline_kind ?? null]);
  const outcome = fact.reason === "revision_conflict" ? "incomplete"
    : fact.outcome === "recorded" && fact.replayed ? "replayed" : fact.outcome;
  const updated = await db.query(`UPDATE gmail_digest_mail_items i
      SET processing_results=(i.processing_results-'skip'-'launch') || jsonb_build_object($5::text,
        CASE WHEN $6::text='replayed' AND i.processing_results->>$5='recorded' THEN 'recorded' ELSE $6 END)
      FROM gmail_digest_deliveries dl
      WHERE dl.run_id=$1 AND dl.status='running' AND i.digest_id=dl.digest_id AND i.last_delivery_id=dl.id
        AND i.space_id=$2 AND i.owner_user_id=$3 AND i.google_message_id=$4 AND i.status IN ('pending','review')`,
    [actor.run_id, actor.space_id, actor.on_behalf_of_user_id, fact.source_message_id, key, outcome]);
  if (updated.rowCount !== 1) throw new Error("Gmail application decision lost its delivery");
}

/** Called under the delivery and digest locks, in the reply transaction. A
 * successful read alone is never evidence that this message was handled. */
export async function settleApplicationResults(db: Queryable, digestId: string, deliveryId: string, runId: string, released: string[], now: Date) {
  if (!released.length) return "";
  const rows = (await db.query<Item & { google_message_id: string; attempts: number }>(
    `SELECT google_message_id,attempts,reason,
        CASE WHEN processing_results ? 'skip' AND processing_results->>'launch' IS DISTINCT FROM
          (SELECT launch_id FROM run_attempts WHERE run_id=$4 AND space_id=i.space_id ORDER BY attempt_number DESC LIMIT 1)
          THEN '{}'::jsonb ELSE processing_results END AS processing_results
      FROM gmail_digest_mail_items i
      WHERE digest_id=$3 AND last_delivery_id=$1 AND status='pending' AND google_message_id=ANY($2::varchar[]) FOR UPDATE`,
    [deliveryId, released, digestId, runId])).rows;
  const done: string[] = [], retry: string[] = [], review: string[] = [], conflicts: string[] = [];
  for (const row of rows) {
    const { result } = processingSummary(row);
    if (result === "conflict") conflicts.push(row.google_message_id);
    else if (!result || result === "incomplete") (row.attempts ? review : retry).push(row.google_message_id);
    else done.push(row.google_message_id);
  }
  for (const [ids, status, reason, missing] of [
    [done, "done", null, false], [retry, "pending", null, true],
    [review, "review", "unclear_fact", true], [conflicts, "review", "conflict", false],
  ] as const) {
    if (!ids.length) continue;
    await db.query(`UPDATE gmail_digest_mail_items SET status=$3,reason=$4,updated_at=$5,
      attempts=attempts+CASE WHEN $6 THEN 1 ELSE 0 END,
      processing_results=CASE WHEN $6 THEN (processing_results-'skip'-'launch') || '{"missing":"incomplete"}'::jsonb ELSE processing_results END
      WHERE digest_id=$7 AND last_delivery_id=$1 AND google_message_id=ANY($2::varchar[]) AND status='pending'`,
    [deliveryId, ids, status, reason, now.toISOString(), missing, digestId]);
  }
  return retry.length || review.length || conflicts.length
    ? `\n\nRainver · Incomplete mail processing. Queued for retry: ${retry.length}. Additional messages for review: ${review.length + conflicts.length}.`
    : "";
}
