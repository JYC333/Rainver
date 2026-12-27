import { projectRuleWorkSubject } from "./gmailProjectRuleAuthority.js";
import type { Pool } from "../../../db/pool.js";
import { withTransaction } from "../../../db/tx.js";
import { lockActivePerson } from "../../access/activePerson.js";
import type { Queryable } from "../../routeUtils/common.js";
import { gmailLockedNow, lockGmailOwner } from "./gmailOwnerLock.js";
import { applicationDailyCheck, nextCatchUpSlot } from "./gmailDigestSchedule.js";
import { requestGmailMailboxSync } from "./gmailSyncRequests.js";
import { GMAIL_CATCH_UP_OVERLAP_MS } from "./gmailApplicationCatchUp.js";
import { type CatchUpRow } from "./gmailApplicationCatchUp.js";
import { ms } from "./gmailApplicationCatchUp.js";
import { checkUsable } from "./gmailApplicationCatchUp.js";
import { catchUpRunKey } from "./gmailApplicationCatchUp.js";
import { closeStoppedCatchUpRuns } from "./gmailApplicationCatchUp.js";

/** A slot that cannot start because the owner's own recovery scan runs is tried again after this. */
const RECOVERY_BUSY_RETRY_MS = 5 * 60_000;

/**
 * Starts the due daily checks: each active automation whose slot passed gets one dated scan of its own window and a sync
 * request. A slot passed while the server was down starts now, reaching back to the last finished check. A previous check
 * still running absorbs this slot (its successor's window starts where it ends); one of the owner's recovery scans makes
 * the slot wait. A lost consent or connection moves only the slot: the automation's own start ends it as before.
 */
export async function startDueApplicationCatchUps(pool: Pool, limit = 20): Promise<number> {
  await closeStoppedCatchUpRuns(pool);
  const due = (await pool.query<{ id: string; space_id: string; owner_user_id: string; gmail_connection_id: string }>(
    `SELECT id,space_id,owner_user_id,gmail_connection_id FROM gmail_digests
      WHERE kind='application' AND status='active' AND waiting_on IS NULL
        AND (catch_up_next_at<=now() OR (run_requested_at<=now() AND run_requested_at IS DISTINCT FROM catch_up_started_at))
      ORDER BY LEAST(catch_up_next_at,run_requested_at),id LIMIT $1`, [limit])).rows;
  let started = 0;
  for (const head of due) {
    if (await withTransaction(pool, (tx) => startCatchUp(tx, head))) started += 1;
  }
  return started;
}

async function startCatchUp(db: Queryable, head: { id: string; space_id: string; owner_user_id: string; gmail_connection_id: string }): Promise<boolean> {
  let personActive = true;
  try { await lockActivePerson(db, head.space_id, head.owner_user_id); } catch { personActive = false; }
  await lockGmailOwner(db, { spaceId: head.space_id, userId: head.owner_user_id });
  const connection = (await db.query<{ status: string }>(`SELECT status FROM gmail_connections WHERE id=$1 FOR SHARE`, [head.gmail_connection_id])).rows[0];
  const row = (await db.query<CatchUpRow & { space_id: string; owner_user_id: string; grant_id: string | null; project_id: string; gmail_connection_id: string; mail_recovery_after: string | Date | null;
    waiting_on: string | null; run_requested_at: string | Date | null }>(
    `SELECT * FROM gmail_digests WHERE id=$1 FOR UPDATE`, [head.id])).rows[0];
  if (!row || row.status !== "active" || row.kind !== "application" || row.waiting_on) return false;
  const nowMs = new Date(await gmailLockedNow(db)).getTime();
  // A check asked for by hand (`run_requested_at`) runs once and leaves the rule's slots exactly where they are.
  const slotDue = row.catch_up_next_at !== null && ms(row.catch_up_next_at)! <= nowMs;
  const manual = !slotDue && row.run_requested_at != null && ms(row.run_requested_at)! <= nowMs;
  if (!slotDue && !manual) return false;
  const check = applicationDailyCheck(row);
  if (!checkUsable(check)) {
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=NULL,catch_up_started_at=NULL,run_requested_at=NULL,updated_at=now() WHERE id=$1`, [row.id]);
    await closeStoppedCatchUpRuns(db, [row.id]);
    return false;
  }
  // A rule that has no further slot (its end passed) stops after this check.
  const next = manual ? (row.catch_up_next_at === null ? null : new Date(row.catch_up_next_at).toISOString()) : nextCatchUpSlot(check, new Date(nowMs))?.toISOString() ?? null;
  const { applicationDigestConsentLive } = await import("./gmailDigestRunAdmission.js");
  if (!personActive || connection?.status !== "active" || !await applicationDigestConsentLive(db, row, true)) {
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=$2,run_requested_at=NULL,updated_at=now() WHERE id=$1`, [row.id, next]);
    return false;
  }
  // The work decision as the rule itself (ADR 0040), before anything starts: a person's own rule runs only on its owner's
  // live standing and while its Project is active; any rule of an archived or deleted Project starts nothing. Only the
  // slot moves (as for a lost consent): no run record is opened, and an unarchived Project's next slot runs again.
  const { workCapabilityRefusal } = await import("../../access/workSubjects.js");
  const refusal = await workCapabilityRefusal(db, "gmail_application_update", row.space_id, row.id, "execute", null, projectRuleWorkSubject);
  if (refusal && ((row as unknown as { ownership?: string }).ownership !== "project" || refusal.decision.reason === "project_not_active")) {
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=$2,run_requested_at=NULL,updated_at=now() WHERE id=$1`, [row.id, next]);
    return false;
  }
  // A Project rule scans only on its live basis, judged now (an offer that expired, ended or no longer covers it makes the
  // rule wait for an editor at once, never at a later heartbeat): `projectRuleBasis`.
  if ((row as unknown as { ownership?: string }).ownership === "project") {
    const { admitProjectRuleStep } = await import("./gmailProjectRules.js");
    if (!await admitProjectRuleStep(db, row as unknown as import("./gmailDigests.js").DigestRow)) return false;
  }
  // A check asked for by hand that is the one running (its request is marked with its start) is being answered.
  if (manual && row.catch_up_started_at !== null && ms(row.run_requested_at) === ms(row.catch_up_started_at)) return false;
  if (row.mail_recovery_after !== null && manual) {
    // A check by hand waits for the one running (its slots untouched) and is tried again shortly.
    await db.query(`UPDATE gmail_digests SET run_requested_at=$2,updated_at=now() WHERE id=$1`, [row.id, new Date(nowMs + RECOVERY_BUSY_RETRY_MS).toISOString()]);
    return false;
  }
  if (row.mail_recovery_after !== null) {
    // The previous daily check still runs: this slot's mail is in the next window, which starts where that one ends; a
    // rule's last slot has no next window, so it waits for that check. The owner's own recovery scan runs: this check
    // waits for it rather than replacing it.
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=$2,updated_at=now() WHERE id=$1`,
      [row.id, row.catch_up_started_at !== null && next !== null ? next : new Date(nowMs + RECOVERY_BUSY_RETRY_MS).toISOString()]);
    return false;
  }
  const coverage = ms(row.covered_until)!;
  const from = Math.max(coverage, (ms(row.catch_up_checked_until) ?? coverage) - GMAIL_CATCH_UP_OVERLAP_MS);
  // A check by hand stays requested until it finishes (`run_requested_at` = its start): a failed or stopped check is asked
  // again on the next heartbeat, a finished one answers it once (`gmailMailboxSync.ts`); its slots never move. Its real
  // trigger is kept with it (`catch_up_trigger`) and starts its run record, so neither its result nor the mail it finds
  // is ever told apart later by guessing.
  const startedIso = new Date(nowMs).toISOString();
  await db.query(`UPDATE gmail_digests SET mail_recovery_after=$2,mail_recovery_message_ids=NULL,catch_up_started_at=$3,catch_up_next_at=$4,
      run_requested_at=CASE WHEN $5 THEN $3::timestamptz ELSE NULL END,catch_up_trigger=$6,
      catch_up_last_found=0,catch_up_partial=false,updated_at=$3 WHERE id=$1`,
    [row.id, new Date(from).toISOString(), startedIso, next, manual, manual ? "manual" : "catch_up"]);
  const { workRunStarted } = await import("../../access/workRuns.js");
  await workRunStarted(db, { spaceId: row.space_id, category: "gmail_application_update", itemId: row.id, trigger: manual ? "manual" : "catch_up",
    runKey: catchUpRunKey(row.id, startedIso) });
  await requestGmailMailboxSync(db, row.gmail_connection_id, "monitor");
  return true;
}
