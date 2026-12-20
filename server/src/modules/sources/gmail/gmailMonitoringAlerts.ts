/**
 * The owner's notice when Gmail monitoring really stops working, and when it works again.
 *
 * The Sources heartbeat judges every monitored mailbox and application automation from the same view everyone reads
 * (`gmailMonitoringHealth.ts`) and keeps one durable incident per subject (`gmail_monitoring_incidents`):
 *
 * - **Observed first.** A problem is announced only after it was seen continuously for its own time (`PROBLEMS`), so a
 *   restart, a short outage or one failed call says nothing. Downtime of this server is not counted: the first pass
 *   after it only starts the clock.
 * - **One notice per subject**, private to the mailbox owner and content-free. It is updated in place: announced once,
 *   not repeated while the problem lasts, replaced when a worse one appears, and changed to "working again" after
 *   ten minutes without the problem.
 * - **What it says and how often it is announced are separate.** A problem that comes and goes by itself is not announced
 *   again within six hours, but a notice never keeps saying "working again" meanwhile: the next pass that sees the
 *   problem corrects it in place, without making it unread, and so does its next recovery. If the problem still lasts
 *   when the six hours are over, it is announced.
 * - **Mailbox checks and application updates are separate subjects:** either may work while the other does not.
 * - **Silent by design:** push not set up, a mailbox without new mail, quota pacing (until it stops checks beyond the
 *   longest interval), a rule paused by hand, a mailbox the owner disconnected, a permission they withdrew, a rule that
 *   ended. When monitoring is turned off this way, its notice is withdrawn without a message, also one that says
 *   "working again".
 *
 * Each subject is handled in its own short transaction with the incident row locked, so two servers announce once.
 */
import type { ServerConfig } from "../../../config.js";
import type { Pool } from "../../../db/pool.js";
import { withTransaction } from "../../../db/tx.js";
import { OperationalAlertService } from "../../notifications/operationalAlerts.js";
import { GMAIL_DIGEST_STUCK_SQL, gmailMailboxHealthRows, gmailMailboxStatus } from "./gmailMonitoringHealth.js";

const MINUTE = 60_000;
export const GMAIL_ALERT_LIMITS = Object.freeze({
  /** A problem must stay away this long before "working again" is announced. */
  recoveryHoldMs: 10 * MINUTE,
  /** The same self-healing problem of the same subject is not announced again sooner than this. */
  repeatMs: 6 * 60 * MINUTE,
});

/**
 * How long each problem is observed before its owner is told, which one replaces another (higher rank), and whether it can
 * come and go by itself: only such a one is held to `repeatMs`; one that needs the owner is announced every time.
 */
const PROBLEMS = {
  gmail_push_unconfirmed: { afterMs: 60 * MINUTE, rank: 1, transient: true, title: "Gmail push notifications are not arriving",
    message: "New mail is still found by scheduled checks, but not in real time. Whoever runs this Rainver instance can check its Pub/Sub subscription. Open the Gmail connector for details." },
  gmail_monitoring_delayed: { afterMs: 20 * MINUTE, rank: 2, transient: true, title: "Gmail monitoring is not working normally",
    message: "Recent checks of your mailbox were late or failed. Rainver keeps retrying, and mail is not lost. Open the Gmail connector to see the last successful check and the next attempt." },
  gmail_reauth_required: { afterMs: 0, rank: 3, transient: false, title: "Gmail monitoring stopped: reconnect your mailbox",
    message: "Google no longer accepts the connection, so new mail is not checked. Reconnect it in the Gmail connector. Automatic application updates also need a new confirmation card afterwards." },
  gmail_application_updates_delayed: { afterMs: 5 * MINUTE, rank: 1, transient: true, title: "Automatic application updates are stuck",
    message: "Your mailbox may still be checked, but new mail has been waiting for this automation for more than 30 minutes. Rainver keeps retrying. Open the Gmail connector to see why and what to do." },
  gmail_application_updates_paused: { afterMs: 0, rank: 2, transient: false, title: "Automatic application updates were paused",
    message: "They stopped because of a problem and no longer process new mail, even if your mailbox is still checked for other rules. Open the Gmail connector to see the reason, then confirm a new card to continue." },
} as const;
export type GmailProblem = keyof typeof PROBLEMS;

const RECOVERED: Record<GmailProblem, { title: string; message: string }> = {
  gmail_push_unconfirmed: { title: "Gmail push notifications arrive again", message: "New mail is found in real time again." },
  gmail_monitoring_delayed: { title: "Gmail monitoring works again", message: "Checks of your mailbox succeed again and continue from where they stopped." },
  gmail_reauth_required: { title: "Your Gmail mailbox is connected again", message: "New-mail monitors continue by themselves." },
  gmail_application_updates_delayed: { title: "Automatic application updates continue", message: "Waiting mail is being processed again." },
  gmail_application_updates_paused: { title: "Automatic application updates are on again", message: "They check new mail again." },
};
const NEW_CARD = " Automatic application updates that stopped with it need a new confirmation card: ask for it in the Project's conversation.";
const NOT_RESUMED = "Monitoring did not resume: reconnecting does not restart the automatic application updates that stopped with it, and no other rule checks this mailbox. They need a new confirmation card: ask for it in the Project's conversation. Reading mail on request already works.";

interface Subject {
  id: string; connectionId: string; digestId: string | null; spaceId: string; ownerUserId: string;
  /** What is wrong now; null when well. */
  problem: GmailProblem | null;
  /** Still meant to work. Otherwise its owner turned it off, and nothing is announced. */
  monitored: boolean;
  errorCode: string | null;
  newCardNeeded: boolean;
  /** Whether new-mail monitors are on: only they continue by themselves after a reconnect. */
  monitors?: boolean;
}

/** Judge everything that is monitored or has an open incident. Returns how many notices were announced. */
export async function checkGmailMonitoringHealth(pool: Pool, config: ServerConfig): Promise<{ alerted: number; recovered: number }> {
  let alerted = 0, recovered = 0;
  const tally = async (subject: Subject) => {
    const outcome = await settleIncident(pool, subject);
    if (outcome === "alerted") alerted += 1;
    if (outcome === "recovered") recovered += 1;
  };
  for (let after = ""; ;) {
    const rows = await gmailMailboxHealthRows(pool, `c.id>$1 AND c.status IN ('active','reauth_required')
      AND EXISTS (SELECT 1 FROM space_memberships m WHERE m.space_id=c.space_id AND m.user_id=c.owner_user_id AND m.status='active')
      ORDER BY c.id LIMIT 200`, [after]);
    for (const row of rows) {
      const status = gmailMailboxStatus(config, row);
      const problem: GmailProblem | null = status.mode === "stopped" ? "gmail_reauth_required" : status.mode === "delayed" ? "gmail_monitoring_delayed"
        : status.mode !== "off" && ["unconfirmed", "renewal_failed", "expired"].includes(status.push) ? "gmail_push_unconfirmed" : null;
      await tally({ id: row.gmail_connection_id, connectionId: row.gmail_connection_id, digestId: null, spaceId: row.space_id, ownerUserId: row.owner_user_id,
        problem, monitored: status.mode !== "off" || row.reauth_ended > 0, newCardNeeded: row.reauth_ended > 0, monitors: row.active_monitors > 0,
        errorCode: problem === "gmail_push_unconfirmed" ? status.push_error_code : status.last_error_code });
    }
    if (rows.length < 200) break;
    after = rows[rows.length - 1]!.gmail_connection_id;
  }
  const digests = (await pool.query<{ id: string; gmail_connection_id: string; space_id: string; owner_user_id: string; status: string; last_error_code: string | null; stuck: boolean }>(
    `SELECT d.id,d.gmail_connection_id,d.space_id,d.owner_user_id,d.status,d.last_error_code,
            ${GMAIL_DIGEST_STUCK_SQL} AS stuck
       FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id
       JOIN plugin_data_grants g ON g.id=d.grant_id AND g.status='active'
      WHERE d.kind='application' AND d.status IN ('active','paused') AND c.status='active'
        AND EXISTS (SELECT 1 FROM space_memberships m WHERE m.space_id=d.space_id AND m.user_id=d.owner_user_id AND m.status='active')`)).rows;
  for (const row of digests) {
    const pausedForReason = row.status === "paused" && row.last_error_code !== null;
    await tally({ id: row.id, connectionId: row.gmail_connection_id, digestId: row.id, spaceId: row.space_id, ownerUserId: row.owner_user_id,
      problem: pausedForReason ? "gmail_application_updates_paused" : row.stuck ? "gmail_application_updates_delayed" : null,
      monitored: row.status === "active" || pausedForReason, errorCode: row.last_error_code, newCardNeeded: false });
  }
  // Incidents of mailboxes disconnected, rules ended or people who left since: withdrawn without a word.
  const seen = digests.map((row) => row.id);
  const gone = (await pool.query<{ subject_id: string; gmail_connection_id: string; digest_id: string | null; space_id: string; owner_user_id: string }>(
    `SELECT i.* FROM gmail_monitoring_incidents i JOIN gmail_connections c ON c.id=i.gmail_connection_id
      WHERE CASE WHEN i.digest_id IS NOT NULL THEN NOT (i.digest_id=ANY($1::varchar[]))
        ELSE c.status NOT IN ('active','reauth_required')
          OR NOT EXISTS (SELECT 1 FROM space_memberships m WHERE m.space_id=c.space_id AND m.user_id=c.owner_user_id AND m.status='active') END`, [seen])).rows;
  for (const row of gone) {
    await tally({ id: row.subject_id, connectionId: row.gmail_connection_id, digestId: row.digest_id, spaceId: row.space_id, ownerUserId: row.owner_user_id,
      problem: null, monitored: false, errorCode: null, newCardNeeded: false });
  }
  return { alerted, recovered };
}

interface Incident {
  code: GmailProblem; problem_open: boolean; first_seen_at: string | Date; healthy_since: string | Date | null; now: string | Date;
  /** What the notice is about and, while it says there is a problem, since when. */
  notice_code: GmailProblem | null; alerted_at: string | Date | null;
  /** The last announcement, which `repeatMs` counts from. */
  alerted_code: GmailProblem | null; last_alert_at: string | Date | null;
}
const ms = (value: string | Date) => new Date(value).getTime();

async function settleIncident(pool: Pool, subject: Subject): Promise<"alerted" | "recovered" | null> {
  if (!subject.problem) {
    const known = (await pool.query<Pick<Incident, "alerted_at" | "problem_open">>(`SELECT alerted_at,problem_open FROM gmail_monitoring_incidents WHERE subject_id=$1`, [subject.id])).rows[0];
    if (!known || subject.monitored && known.alerted_at === null && !known.problem_open) return null;
  }
  return withTransaction(pool, async (tx) => {
    if (subject.problem) {
      await tx.query(`INSERT INTO gmail_monitoring_incidents (subject_id,gmail_connection_id,digest_id,space_id,owner_user_id,code,problem_open,first_seen_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,true,clock_timestamp(),clock_timestamp()) ON CONFLICT (subject_id) DO NOTHING`,
        [subject.id, subject.connectionId, subject.digestId, subject.spaceId, subject.ownerUserId, subject.problem]);
    }
    const row = (await tx.query<Incident>(`SELECT *,clock_timestamp() AS now FROM gmail_monitoring_incidents WHERE subject_id=$1 FOR UPDATE`, [subject.id])).rows[0];
    if (!row) return null;
    const now = ms(row.now), alerts = new OperationalAlertService(tx), key = `gmail_monitoring:${subject.id}`;
    if (!subject.monitored) {
      if (row.notice_code !== null) await alerts.clear(subject.spaceId, key);
      await tx.query(`DELETE FROM gmail_monitoring_incidents WHERE subject_id=$1`, [subject.id]);
      return null;
    }
    const problem = subject.problem, rule = problem ? PROBLEMS[problem] : null;
    let notice = row.notice_code, since = row.alerted_at === null ? null : ms(row.alerted_at), alertedCode = row.alerted_code, lastAlert = row.last_alert_at === null ? null : ms(row.last_alert_at);
    /** The problem the notice tells of now, and whether it was announced or only corrected to that. */
    const shown = since === null ? null : notice, announced = since !== null && lastAlert !== null && lastAlert >= since;
    let outcome: "alerted" | "recovered" | null = null;
    // The problem shown is gone once neither it nor a worse one is seen; a lesser one left over is tracked on its own.
    const gone = shown !== null && problem !== shown && !(rule && rule.rank > PROBLEMS[shown].rank);
    let healthySince = !gone ? null : row.healthy_since === null ? now : ms(row.healthy_since);
    const recovered = healthySince !== null && now - healthySince >= GMAIL_ALERT_LIMITS.recoveryHoldMs;
    if (shown !== null && recovered) {
      const text = RECOVERED[shown];
      // Reconnected with application updates only: nothing continues by itself, so the notice must not say it does.
      const message = shown === "gmail_reauth_required" && subject.newCardNeeded && subject.monitors === false ? NOT_RESUMED : text.message + (subject.newCardNeeded ? NEW_CARD : "");
      await write(alerts, subject, key, announced, { title: text.title, message, problem: shown, state: "recovered", newCardNeeded: subject.newCardNeeded });
      since = healthySince = null;
      if (announced) outcome = "recovered";
    }
    // The clock of this problem restarts when another took its place, and after a pass without it.
    const firstSeen = problem && row.code === problem && row.problem_open ? ms(row.first_seen_at) : now;
    if (problem !== null && rule !== null) {
      const open = since === null ? null : shown;
      const told = open !== null && (announced ? rule.rank <= PROBLEMS[open].rank : rule.rank < PROBLEMS[open].rank);
      const tooSoon = rule.transient && alertedCode === problem && lastAlert !== null && now - lastAlert < GMAIL_ALERT_LIMITS.repeatMs;
      const announce = !told && !tooSoon && now - firstSeen >= rule.afterMs;
      // Until it may be announced, a notice that says "working again" is corrected at once.
      const correct = !announce && open === null && notice !== null && rule.rank >= PROBLEMS[notice].rank;
      if (announce || correct) {
        await write(alerts, subject, key, announce, { title: rule.title, message: rule.message, problem, state: "problem" });
        notice = problem; since = now; healthySince = null;
        if (announce) { alertedCode = problem; lastAlert = now; outcome = "alerted"; }
      }
    }
    if (!problem && notice === null) {
      await tx.query(`DELETE FROM gmail_monitoring_incidents WHERE subject_id=$1`, [subject.id]);
    } else {
      const time = (value: number | null) => value === null ? null : new Date(value).toISOString();
      await tx.query(`UPDATE gmail_monitoring_incidents SET code=$2,problem_open=$3,first_seen_at=$4,healthy_since=$5,updated_at=$6,
          notice_code=$7,alerted_at=$8,alerted_code=$9,last_alert_at=$10 WHERE subject_id=$1`,
        [subject.id, problem ?? row.code, problem !== null, time(firstSeen), time(healthySince), time(now), notice, time(since), alertedCode, time(lastAlert)]);
    }
    return outcome;
  });
}

/** Private to the mailbox owner, without address, sender, count or Project. The web shows `problem` and `state` in the reader's language. Only `announce` makes it unread. */
function write(alerts: OperationalAlertService, subject: Subject, key: string, announce: boolean, input: { title: string; message: string; problem: GmailProblem; state: "problem" | "recovered"; newCardNeeded?: boolean }) {
  const alert = {
    kind: "gmail_monitoring_health" as const, spaceId: subject.spaceId, userId: subject.ownerUserId, projectId: null, title: input.title, message: input.message, dedupeKey: key,
    payload: { pointer_type: "gmail_monitoring_health", connection_id: subject.connectionId, ...(subject.digestId ? { digest_id: subject.digestId } : {}),
      problem: input.problem, state: input.state, ...(input.newCardNeeded ? { new_card_needed: true } : {}), ...(input.state === "problem" && subject.errorCode ? { error_code: subject.errorCode } : {}) },
  };
  return announce ? alerts.emit(alert) : alerts.amend(alert);
}
