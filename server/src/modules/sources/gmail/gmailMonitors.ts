/**
 * Gmail V2 monitors: the owner's private rules, their sync cursor row, the
 * proposal applier that creates them, the owner's commands, the wake-up of a
 * background sync and retention. Every writer takes the Gmail lock order:
 * active person → owner mutex → connection → monitor / sync rows.
 *
 * Privacy is structural, as for connections: every read and write is keyed
 * by the caller as owner; another person's monitor — a Project owner's or a
 * Space admin's included — is the hidden 404. A monitor's optional Project is
 * a context label; it adds no reader.
 */
import { randomUUID } from "node:crypto";
import {
  GmailMonitorProposalPayloadSchema, type GmailMonitor, type GmailMonitorList,
  GMAIL_MONITOR_LIMITS,
} from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { lockActivePerson } from "../../access/activePerson.js";
import type { ProposalApplierRegistry } from "../../proposals/applierRegistry.js";
import { type Queryable } from "../../routeUtils/common.js";
import { hidden, OperationError, OperationRefusal } from "../../systemActions/operations/errors.js";
import { canReadProject } from "../../projects/access.js";
import { gmailLockedNow, lockGmailOwner } from "./gmailConnections.js";
import { gmailWebUrl } from "./gmailMessageText.js";
import { identicalGmailMonitor, parseGmailMonitorCriteria } from "./gmailMonitorCriteria.js";
import { gmailMailboxHealthRows, gmailMailboxStatus } from "./gmailMonitoringHealth.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";
import { GMAIL_SYNC_JOB, requestGmailMailboxSync } from "./gmailSyncRequests.js";

export { GMAIL_SYNC_JOB, enqueueDueGmailMailboxSyncs, requestGmailMailboxSync } from "./gmailSyncRequests.js";
type Identity = { spaceId: string; userId: string };

interface MonitorRow {
  id: string; space_id: string; owner_user_id: string; gmail_connection_id: string; project_id: string | null; purpose: string;
  criteria: unknown; status: "active" | "paused" | "retired"; active_since: string | Date; match_count: number; last_matched_at: string | Date | null;
  created_at: string | Date; updated_at: string | Date;
}
const isoOf = (value: string | Date) => new Date(value).toISOString();
const isoOrNull = (value: string | Date | null) => value === null ? null : isoOf(value);

function monitorDto(row: MonitorRow): GmailMonitor | null {
  // A monitor the upgrade retired is history only: its matches stay listed below, the rule itself is gone for the owner.
  if (row.status === "retired") return null;
  const criteria = parseGmailMonitorCriteria(row.criteria);
  if (!criteria) return null;
  return {
    id: row.id, connection_id: row.gmail_connection_id, project_id: row.project_id, purpose: row.purpose, criteria, status: row.status,
    active_since: isoOf(row.active_since), match_count: row.match_count, last_matched_at: isoOrNull(row.last_matched_at),
    created_at: isoOf(row.created_at), updated_at: isoOf(row.updated_at),
  };
}

/**
 * The cursor row a monitor needs. When the connection had no other active
 * monitor, monitoring (re)starts from `baseline`: the current mailbox position
 * plus only mail received since `activeSince`, never the inbox's history
 * (`restart`). `resumed` is the wider case, also when the cursor is kept for a
 * recovery: nothing was checked and pushes were ignored meanwhile, so health is
 * judged from now and the watch is asked again and has to prove itself. A
 * further rule on a mailbox already monitored changes neither.
 */
export async function ensureGmailSyncState(db: Queryable, input: { connectionId: string; spaceId: string; ownerUserId: string; restart: boolean; resumed?: boolean; now: string }): Promise<void> {
  await db.query(
    `INSERT INTO gmail_mailbox_sync_states (gmail_connection_id,space_id,owner_user_id,history_id,state,recovery_after,recovery_partial,
       sync_requested_at,next_poll_at,failure_count,monitoring_since,created_at,updated_at)
     VALUES ($1,$2,$3,NULL,'baseline',NULL,false,$4,$4,0,$4,$4,$4)
     ON CONFLICT (gmail_connection_id) DO UPDATE SET
       state=CASE WHEN $5 THEN 'baseline' ELSE gmail_mailbox_sync_states.state END,
       recovery_after=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.recovery_after END,
       record_history_id=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.record_history_id END,
       record_offset=CASE WHEN $5 THEN 0 ELSE gmail_mailbox_sync_states.record_offset END,
       recovery_partial=CASE WHEN $5 THEN false ELSE gmail_mailbox_sync_states.recovery_partial END,
       scan_history_id=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.scan_history_id END,
       scan_message_ids=CASE WHEN $5 THEN NULL ELSE gmail_mailbox_sync_states.scan_message_ids END,
       monitoring_since=CASE WHEN $6 THEN $4 ELSE gmail_mailbox_sync_states.monitoring_since END,
       watch_checked_at=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.watch_checked_at END,
       last_push_at=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.last_push_at END,
       push_unconfirmed_since=CASE WHEN $6 THEN NULL ELSE gmail_mailbox_sync_states.push_unconfirmed_since END,
       sync_requested_at=$4,next_poll_at=LEAST(gmail_mailbox_sync_states.next_poll_at,$4::timestamptz),updated_at=$4`,
    [input.connectionId, input.spaceId, input.ownerUserId, input.now, input.restart, input.restart || input.resumed === true],
  );
}

async function otherActiveMonitors(db: Queryable, connectionId: string, exceptId: string | null): Promise<boolean> {
  // An active application-update automation (ADR 0034) keeps the same cursor going.
  return (await db.query(`SELECT 1 FROM gmail_monitor_rules WHERE gmail_connection_id=$1 AND status='active' AND ($2::varchar IS NULL OR id<>$2)
      UNION ALL SELECT 1 FROM gmail_digests WHERE gmail_connection_id=$1 AND kind='application' AND status='active' LIMIT 1`,
    [connectionId, exceptId])).rows.length > 0;
}

/** Owner lock prefix for every monitor write: person, then the owner mutex. */
async function lockOwner(db: Queryable, identity: Identity): Promise<void> {
  try { await lockActivePerson(db, identity.spaceId, identity.userId); } catch { throw hidden(); }
  await lockGmailOwner(db, identity);
}

async function lockOwnedMonitor(db: Queryable, identity: Identity, monitorId: string): Promise<MonitorRow> {
  const row = (await db.query<MonitorRow>(`SELECT * FROM gmail_monitor_rules WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR UPDATE`,
    [monitorId, identity.spaceId, identity.userId])).rows[0];
  if (!row) throw hidden();
  return row;
}

export async function authorizeGmailMonitorCommand(db: Queryable, identity: Identity, monitorId: string): Promise<void> {
  await lockOwner(db, identity);
  await lockOwnedMonitor(db, identity, monitorId);
}

/** Pause or resume. Resuming starts again from now: mail that arrived while paused never reminds. */
export async function setGmailMonitorStatusIn(db: Queryable, identity: Identity, monitorId: string, status: "active" | "paused") {
  await lockOwner(db, identity);
  const row = await lockOwnedMonitor(db, identity, monitorId);
  if (row.status === "retired") {
    throw new OperationRefusal(409, "gmail", "This monitor ended with the upgrade and cannot be turned back on; ask for a new one.", { code: "gmail_monitor_retired" });
  }
  if (row.status !== status) {
    const now = await gmailLockedNow(db);
    if (status === "active") {
      const connection = (await db.query<{ status: string }>(`SELECT status FROM gmail_connections WHERE id=$1 FOR SHARE`, [row.gmail_connection_id])).rows[0];
      if (connection?.status !== "active") throw new OperationError("operation_conflict", 409);
      const restart = !(await otherActiveMonitors(db, row.gmail_connection_id, row.id));
      await db.query(`UPDATE gmail_monitor_rules SET status='active',active_since=$2,updated_at=$2 WHERE id=$1`, [row.id, now]);
      await ensureGmailSyncState(db, { connectionId: row.gmail_connection_id, spaceId: row.space_id, ownerUserId: row.owner_user_id, restart, now });
      await requestGmailMailboxSync(db, row.gmail_connection_id, "monitor");
    } else {
      await db.query(`UPDATE gmail_monitor_rules SET status='paused',updated_at=$2 WHERE id=$1`, [row.id, now]);
    }
  }
  return { monitor_id: row.id, space_id: row.space_id, status };
}

/** Hard delete of the owner's monitor; its match ledger cascades. Earlier Inbox pointers stay as history. */
export async function deleteGmailMonitorIn(db: Queryable, identity: Identity, monitorId: string) {
  await lockOwner(db, identity);
  const row = await lockOwnedMonitor(db, identity, monitorId);
  await db.query(`DELETE FROM gmail_monitor_rules WHERE id=$1`, [row.id]);
  return { monitor_id: row.id, space_id: row.space_id, deleted: true as const };
}

/**
 * `gmail_monitor_create` applier. Only the proposal's owner — the person whose
 * turn drafted it — may accept, and only while they still own the connection
 * and it is active; anyone else (Space owner or admin included) is the hidden
 * 404. `active_since` is the acceptance instant on the database clock.
 *
 * A card that offers a mailbox choice (`mailbox_choices`, drafted where others
 * read) applies only once the owner chose one of those mailboxes on it and
 * accepts the revision they were shown (`revisionConfirmed`); a list entry that
 * cannot show the choice never accepts it (`proposalChosenOnCard`). An identical
 * monitor of the owner on that mailbox is reused instead of duplicated: an
 * active one stays as it is. A paused one resumes from now only when the card
 * said so (`existing_monitor_id`/`_status` name that paused monitor); an older
 * card that described it as active or absent never resumes what the owner
 * paused since — it is refused, and the owner resumes it themselves or asks
 * again. Accepting a card twice, or two cards for the same monitor, never
 * creates a second one (the identical lookup runs under the owner's locks).
 */
export function registerGmailMonitorProposalApplier(registry: ProposalApplierRegistry): void {
  registry.register("gmail_monitor_create", async ({ db, proposal, userId, ownerCardDecision, revisionConfirmed }) => {
    const payload = GmailMonitorProposalPayloadSchema.parse(proposal.payload_json);
    // Only the owner, deciding directly on their card (never an Agent carrying the decision).
    if (!ownerCardDecision || !proposal.owner_user_id || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
    if (payload.mailbox_choices && (!payload.connection_id || !payload.mailbox_choices.includes(payload.connection_id) || !revisionConfirmed)) {
      throw new OperationRefusal(409, "gmail", "Choose the mailbox on the card in its conversation, then accept it there.", { code: "gmail_monitor_mailbox_not_chosen" });
    }
    if (!payload.connection_id) throw new OperationError("operation_conflict", 409);
    const identity = { spaceId: proposal.space_id, userId };
    await lockOwner(db, identity);
    const connection = (await db.query<{ id: string; status: string }>(
      `SELECT id,status FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
      [payload.connection_id, identity.spaceId, userId])).rows[0];
    if (!connection) throw hidden();
    if (connection.status !== "active") throw new OperationError("operation_conflict", 409);
    // Explicitly another one (ADR 0039 §3): never folded into an identical monitor; the per-mailbox limit still applies.
    const same = payload.create_new ? null : await identicalGmailMonitor(db, { spaceId: identity.spaceId, ownerUserId: userId, connectionId: connection.id, criteria: payload.criteria, lock: true });
    if (same) {
      // Never a second rule for the same thing: an active one is kept, a paused one resumes as the owner's own resume
      // does — but only when this card told them so; a pause made after it was drafted is never silently undone.
      if (same.status === "paused") {
        if (payload.existing_monitor_id !== same.id || payload.existing_monitor_status !== "paused") {
          throw new OperationRefusal(409, "gmail", "You have this same monitor on this mailbox, paused since this card was drafted. Accepting it would not resume it: resume it yourself under Connectors → Gmail or in your status panel, or ask for a new card.", { code: "gmail_monitor_card_outdated" });
        }
        await setGmailMonitorStatusIn(db, identity, same.id, "active");
      }
      return { result_type: "gmail_monitor", result: { monitor_id: same.id, connection_id: connection.id, reused: true } };
    }
    const count = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM gmail_monitor_rules WHERE gmail_connection_id=$1 AND status<>'retired'`, [connection.id])).rows[0]!.n;
    if (count >= GMAIL_MONITOR_LIMITS.rulesPerConnection) throw new OperationError("operation_conflict", 409);
    // The Project is a label the owner can still read; otherwise the monitor simply carries none.
    const projectId = payload.target_project_id && await canReadProject(db, identity.spaceId, payload.target_project_id, userId) ? payload.target_project_id : null;
    const restart = !(await otherActiveMonitors(db, connection.id, null));
    const now = await gmailLockedNow(db);
    const id = randomUUID();
    await db.query(
      `INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,project_id,purpose,criteria,status,active_since,proposal_id,
         match_count,last_matched_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'active',$8,$9,0,NULL,$8,$8)`,
      [id, identity.spaceId, userId, connection.id, projectId, payload.purpose.trim(), JSON.stringify(payload.criteria), now, proposal.id]);
    await ensureGmailSyncState(db, { connectionId: connection.id, spaceId: identity.spaceId, ownerUserId: userId, restart, now });
    await requestGmailMailboxSync(db, connection.id, "monitor");
    return { result_type: "gmail_monitor", result: { monitor_id: id, connection_id: connection.id } };
  });
}

/** The caller's monitors, pending monitor cards, content-free sync status and recent match ids/links. */
export async function listGmailMonitors(db: Queryable, config: ServerConfig, identity: Identity): Promise<GmailMonitorList> {
  const monitors = (await db.query<MonitorRow>(
    `SELECT r.* FROM gmail_monitor_rules r WHERE r.space_id=$1 AND r.owner_user_id=$2 ORDER BY r.created_at DESC,r.id LIMIT 1000`,
    [identity.spaceId, identity.userId])).rows.map(monitorDto).filter((row): row is GmailMonitor => row !== null);
  const sync = (await gmailMailboxHealthRows(db, "c.space_id=$1 AND c.owner_user_id=$2 ORDER BY s.created_at LIMIT 100", [identity.spaceId, identity.userId]))
    .map((row) => gmailMailboxStatus(config, row));
  const recent = (await db.query<{ rule_id: string; google_message_id: string; matched_at: string | Date; mailbox_email: string }>(
    `SELECT m.rule_id,m.google_message_id,m.matched_at,c.mailbox_email FROM gmail_monitor_matches m
       JOIN gmail_monitor_rules r ON r.id=m.rule_id JOIN gmail_connections c ON c.id=r.gmail_connection_id
      WHERE m.space_id=$1 AND m.owner_user_id=$2 ORDER BY m.matched_at DESC,m.google_message_id LIMIT 50`,
    [identity.spaceId, identity.userId])).rows.map((row) => ({
    monitor_id: row.rule_id, google_message_id: row.google_message_id, gmail_url: gmailWebUrl(row.mailbox_email, row.google_message_id), matched_at: isoOf(row.matched_at),
  }));
  // The caller's own pending cards, wherever they were drafted: the generic Proposal list carries no payload, so this is
  // where Connectors → Gmail reads their mailbox and criteria for a decision.
  const drafts = (await db.query<{ id: string; created_at: string | Date; payload_json: unknown }>(
    `SELECT id,created_at,payload_json FROM proposals WHERE space_id=$1 AND owner_user_id=$2 AND proposal_type='gmail_monitor_create'
        AND visibility='private' AND status='pending' AND (expires_at IS NULL OR expires_at>now()) ORDER BY created_at DESC,id LIMIT 50`,
    [identity.spaceId, identity.userId])).rows.flatMap((row) => {
    const payload = GmailMonitorProposalPayloadSchema.safeParse(row.payload_json);
    return payload.success ? [{
      id: row.id, created_at: isoOf(row.created_at), connection_id: payload.data.connection_id, purpose: payload.data.purpose,
      criteria: payload.data.criteria, chooses_mailbox: Array.isArray(payload.data.mailbox_choices),
    }] : [];
  });
  return { push_configured: config.gmailPush !== null, monitors, sync, recent_matches: recent, drafts };
}

/** Retention of finished sync Jobs: the short schedule leaves hundreds a day per mailbox, and the cursor row holds the outcome. */
export async function pruneGmailSyncJobs(db: Queryable, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - GMAIL_SYNC_LIMITS.finishedJobRetentionDays * 86_400_000).toISOString();
  const finished = `j.job_type=$1 AND j.status IN ('completed','failed','cancelled') AND j.updated_at<$2`;
  await db.query(`DELETE FROM job_events e USING jobs j WHERE e.job_id=j.id AND ${finished}`, [GMAIL_SYNC_JOB, cutoff]);
  return (await db.query(`DELETE FROM jobs j WHERE ${finished}`, [GMAIL_SYNC_JOB, cutoff])).rowCount ?? 0;
}

/** Retention of the dedup ledger: far older than any history overlap or recovery window. */
export async function pruneGmailMonitorMatches(db: Queryable, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - GMAIL_SYNC_LIMITS.matchRetentionDays * 86_400_000).toISOString();
  return (await db.query(`DELETE FROM gmail_monitor_matches WHERE matched_at<$1`, [cutoff])).rowCount ?? 0;
}
