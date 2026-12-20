/**
 * The owner's durable fault history of a Gmail connection (`gmail_connection_faults`).
 *
 * The alert row (`gmail_monitoring_incidents`) is current state: it debounces the owner's notice and is deleted once the
 * problem is gone. This history is what stays explainable afterwards — when Google refused the authorization, what that
 * stopped, and whether it ended by itself or because the owner reconnected:
 *
 * - **Recorded where it is decided**, in the same transaction: the refresh settlement (`gmailTokenRefresh.ts`) for a
 *   refusal, a lost or unavailable answer and an OAuth client this instance cannot use; the access-token resolver for a
 *   credential it cannot decrypt; the mailbox check for an instance without Gmail OAuth. Nothing is inferred later, and
 *   nothing is recorded for a cause that was not observed: an older stop from before this history has no entry.
 * - **Classes, not text:** `authorization_revoked` and `scope_changed` removed the credential; `configuration_unavailable`
 *   keeps it for the operator to repair; `transient` is retried by itself. Codes are fixed `gmail_*` values, never Google's
 *   body, a token or an address.
 * - **Deduplicated and bounded:** one open entry per class counts repeats (`occurrences`, `last_at`); closed entries are
 *   kept up to `GMAIL_FAULT_RETENTION` per connection and for at most its age limit.
 * - **Closed, never deleted, by recovery:** a later successful refresh or check closes the open temporary ones as
 *   `automatic`; a reconnect closes every open one as `reconnected`; a disconnect as `disconnected`. A restart or an
 *   update touches nothing. Forgetting the connection (or deleting its person or Space) deletes its history with it.
 * - **Owner only, per Space:** each connection row of a mailbox has its own entries in its own Space, read only through
 *   the owner's connection list and their own conversation's status tool.
 */
import { randomUUID } from "node:crypto";
import type { GmailConnectionFault } from "@rainver/protocol";
import { GMAIL_CONNECTION_FAULTS_SHOWN } from "@rainver/protocol";
import type { Queryable } from "../../routeUtils/common.js";
import { GMAIL_REAUTH_ENDED_SQL } from "./gmailMonitoringHealth.js";

export type GmailFaultClass = GmailConnectionFault["fault_class"];
export type GmailFaultImpact = GmailConnectionFault["impact"];

export const GMAIL_FAULT_RETENTION = Object.freeze({ perConnection: 50, maxAgeDays: 365 });
const NO_IMPACT: GmailFaultImpact = { credential_removed: false, active_monitors: 0, application_updates_ended: 0, digests_ended: 0, read_consents_ended: 0 };
const CODE = /^gmail_[a-z_]{1,58}$/;
/** The classes a later success proves over: the authorization itself works again. */
const SELF_HEALING: GmailFaultClass[] = ["transient", "configuration_unavailable"];

interface FaultRow {
  gmail_connection_id: string; fault_class: GmailFaultClass; code: string; source: "token_refresh" | "mailbox_check";
  first_at: string | Date; last_at: string | Date; occurrences: number; impact: Partial<GmailFaultImpact> | null;
  resolved_at: string | Date | null; resolution: GmailConnectionFault["resolution"];
}

/**
 * What a refusal is about to stop on one connection row, counted before the writer ends it: the monitors that stop
 * checking, the application updates and digests and the Project read consents that end with the credential.
 */
export async function gmailFaultImpact(db: Queryable, connectionId: string): Promise<GmailFaultImpact> {
  const row = (await db.query<{ monitors: number; applications: number; digests: number; consents: number }>(
    `SELECT (SELECT count(*)::int FROM gmail_monitor_rules WHERE gmail_connection_id=$1 AND status='active') AS monitors,
            (SELECT count(*)::int FROM gmail_digests WHERE gmail_connection_id=$1 AND kind='application' AND status<>'ended') AS applications,
            (SELECT count(*)::int FROM gmail_digests WHERE gmail_connection_id=$1 AND kind<>'application' AND status<>'ended') AS digests,
            (SELECT count(*)::int FROM plugin_data_grants WHERE connection_id=$1 AND status='active') AS consents`, [connectionId])).rows[0]!;
  return { credential_removed: true, active_monitors: row.monitors, application_updates_ended: row.applications, digests_ended: row.digests, read_consents_ended: row.consents };
}

/**
 * Records one observation on connection rows of one owner (a credential is shared by the rows of one mailbox across
 * Spaces): opens an entry per row, or counts a repeat on the open one of the same class. Call it inside the transaction
 * that decided the outcome, after its locks.
 */
export async function recordGmailConnectionFault(db: Queryable, connectionIds: readonly string[], fault: {
  faultClass: GmailFaultClass; code: string; source: FaultRow["source"]; impact?: (connectionId: string) => Promise<GmailFaultImpact>;
}): Promise<void> {
  if (!CODE.test(fault.code)) throw new Error("gmail fault code must be a fixed gmail_* code");
  for (const connectionId of connectionIds) {
    const impact = fault.impact ? await fault.impact(connectionId) : NO_IMPACT;
    const inserted = await db.query(
      `INSERT INTO gmail_connection_faults (id,gmail_connection_id,space_id,owner_user_id,fault_class,code,source,first_at,last_at,occurrences,impact)
       SELECT $1,c.id,c.space_id,c.owner_user_id,$3,$4,$5,clock_timestamp(),clock_timestamp(),1,$6::jsonb FROM gmail_connections c WHERE c.id=$2
       ON CONFLICT (gmail_connection_id,fault_class) WHERE resolved_at IS NULL DO UPDATE
         SET code=EXCLUDED.code,source=EXCLUDED.source,last_at=clock_timestamp(),occurrences=gmail_connection_faults.occurrences+1
       RETURNING (xmax=0) AS created`,
      [randomUUID(), connectionId, fault.faultClass, fault.code, fault.source, JSON.stringify(impact)]);
    if ((inserted.rows[0] as { created?: boolean } | undefined)?.created) await pruneGmailConnectionFaults(db, connectionId);
  }
}

/** Closes the open entries of these rows; `classes` limits it to what this recovery proves. Closed entries stay. */
export async function resolveGmailConnectionFaults(db: Queryable, connectionIds: readonly string[], resolution: NonNullable<GmailConnectionFault["resolution"]>,
  classes?: readonly GmailFaultClass[]): Promise<void> {
  if (!connectionIds.length) return;
  await db.query(
    `UPDATE gmail_connection_faults SET resolved_at=GREATEST(clock_timestamp(),first_at),resolution=$2
      WHERE gmail_connection_id=ANY($1::varchar[]) AND resolved_at IS NULL AND ($3::varchar[] IS NULL OR fault_class=ANY($3::varchar[]))`,
    [connectionIds, resolution, classes ? [...classes] : null]);
}

/**
 * Closes the open entry of one class only while its latest code is one of `codes`: a recovery that proves only those
 * causes over (a cached token that opened proves the key, not that Google accepts the OAuth client) leaves another open.
 */
export async function resolveGmailConnectionFaultCodes(db: Queryable, connectionIds: readonly string[], resolution: NonNullable<GmailConnectionFault["resolution"]>,
  faultClass: GmailFaultClass, codes: readonly string[]): Promise<void> {
  if (!connectionIds.length) return;
  await db.query(
    `UPDATE gmail_connection_faults SET resolved_at=GREATEST(clock_timestamp(),first_at),resolution=$2
      WHERE gmail_connection_id=ANY($1::varchar[]) AND resolved_at IS NULL AND fault_class=$3 AND code=ANY($4::varchar[])`,
    [connectionIds, resolution, faultClass, [...codes]]);
}

/** Proven over only by Google accepting this instance's client again: a refresh it answered. */
const CLIENT_REJECTED = "gmail_oauth_client_rejected";

/**
 * A successful refresh or check of these rows: Google answered with a working authorization, so temporary faults ended
 * by themselves. A check may have used a token issued before Google began refusing this instance's OAuth client, so
 * only a refresh (`refreshed`) closes that refusal; a check closes every other temporary or configuration fault.
 */
export async function resolveSelfHealedGmailFaults(db: Queryable, connectionIds: readonly string[], options: { refreshed: boolean }): Promise<void> {
  if (options.refreshed || !connectionIds.length) return resolveGmailConnectionFaults(db, connectionIds, "automatic", SELF_HEALING);
  await db.query(
    `UPDATE gmail_connection_faults SET resolved_at=GREATEST(clock_timestamp(),first_at),resolution='automatic'
      WHERE gmail_connection_id=ANY($1::varchar[]) AND resolved_at IS NULL AND fault_class=ANY($2::varchar[])
        AND NOT (fault_class='configuration_unavailable' AND code=$3)`,
    [connectionIds, SELF_HEALING, CLIENT_REJECTED]);
}

async function pruneGmailConnectionFaults(db: Queryable, connectionId: string): Promise<void> {
  await db.query(
    `DELETE FROM gmail_connection_faults WHERE gmail_connection_id=$1 AND resolved_at IS NOT NULL
        AND (resolved_at < clock_timestamp()-make_interval(days=>$3)
          OR id IN (SELECT id FROM gmail_connection_faults WHERE gmail_connection_id=$1 ORDER BY (resolved_at IS NULL) DESC,first_at DESC,id OFFSET $2))`,
    [connectionId, GMAIL_FAULT_RETENTION.perConnection, GMAIL_FAULT_RETENTION.maxAgeDays]);
}

const iso = (value: string | Date) => new Date(value).toISOString();

/** What to do now about one entry, judged from the connection as it is when read. */
function nextStep(row: FaultRow, live: { status: string; needNewCard: number }): GmailConnectionFault["next_step"] {
  if (row.resolved_at === null) {
    if (row.fault_class === "transient") return "wait";
    if (row.fault_class === "configuration_unavailable") return "operator";
    return "reconnect";
  }
  if (row.resolution === "disconnected") return "none";
  // The owner disconnected it on purpose after this was over: an old, resolved refusal asks nothing of them now.
  if (live.status === "disconnected") return "none";
  const ended = (row.impact?.application_updates_ended ?? 0) > 0;
  if (live.status !== "active") return row.fault_class === "authorization_revoked" || row.fault_class === "scope_changed" ? "reconnect" : "none";
  return ended && live.needNewCard > 0 ? "new_card" : "none";
}

function dto(row: FaultRow, live: { status: string; needNewCard: number }): GmailConnectionFault {
  const impact = { ...NO_IMPACT, ...(row.impact ?? {}) };
  return {
    fault_class: row.fault_class, code: row.code, source: row.source, first_at: iso(row.first_at), last_at: iso(row.last_at), occurrences: row.occurrences,
    impact: { credential_removed: impact.credential_removed === true, active_monitors: impact.active_monitors | 0, application_updates_ended: impact.application_updates_ended | 0,
      digests_ended: impact.digests_ended | 0, read_consents_ended: impact.read_consents_ended | 0 },
    resolved_at: row.resolved_at === null ? null : iso(row.resolved_at), resolution: row.resolution, next_step: nextStep(row, live),
  };
}

/**
 * The owner's history of their own connection rows, newest open first, then newest. The caller has already confined
 * `connectionIds` to the person's own rows in the Space it answers for.
 */
export async function listGmailConnectionFaults(db: Queryable, connectionIds: readonly string[], limit = GMAIL_CONNECTION_FAULTS_SHOWN): Promise<Map<string, GmailConnectionFault[]>> {
  const out = new Map<string, GmailConnectionFault[]>();
  if (!connectionIds.length) return out;
  const live = new Map((await db.query<{ id: string; status: string; need_new_card: number }>(
    `SELECT c.id,c.status,(SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND ${GMAIL_REAUTH_ENDED_SQL}) AS need_new_card
       FROM gmail_connections c WHERE c.id=ANY($1::varchar[])`, [connectionIds])).rows.map((row) => [row.id, { status: row.status, needNewCard: row.need_new_card }]));
  const rows = (await db.query<FaultRow>(
    `SELECT * FROM (SELECT f.*,row_number() OVER (PARTITION BY f.gmail_connection_id ORDER BY (f.resolved_at IS NULL) DESC,f.last_at DESC,f.id) AS n
       FROM gmail_connection_faults f WHERE f.gmail_connection_id=ANY($1::varchar[])) ranked WHERE n<=$2
      ORDER BY gmail_connection_id,(resolved_at IS NULL) DESC,last_at DESC,id`, [connectionIds, limit])).rows;
  for (const row of rows) {
    const list = out.get(row.gmail_connection_id) ?? [];
    list.push(dto(row, live.get(row.gmail_connection_id) ?? { status: "disconnected", needNewCard: 0 }));
    out.set(row.gmail_connection_id, list);
  }
  return out;
}

/**
 * One mailbox's history across the owner's connection rows of it (one per Space, sharing one credential), as one list:
 * a refusal of the shared credential is recorded on every row at once, so the entries of one episode — the same class
 * and code on different rows, open, or closed the same way within a minute — are one entry (first and last time across
 * rows, the largest count, the impact added up over the rows). Two faults of the same row are never merged, however close. The caller passes only rows the owner may still see (Spaces they are an
 * active member of); `live` is the mailbox as shown (its status, and what is owed over the same rows), so each
 * `next_step` agrees with the count shown beside it.
 */
export async function listGmailMailboxFaults(db: Queryable, connectionIds: readonly string[], live: { status: string; needNewCard: number },
  limit = GMAIL_CONNECTION_FAULTS_SHOWN): Promise<GmailConnectionFault[]> {
  if (!connectionIds.length) return [];
  const rows = (await db.query<FaultRow>(
    `SELECT * FROM gmail_connection_faults WHERE gmail_connection_id=ANY($1::varchar[]) ORDER BY first_at,id`, [connectionIds])).rows;
  // Each episode keeps the rows it already holds: one row's entries are always separate faults (a repeat of an open one
  // is counted on that one row), so only the same fault on *another* row of the mailbox joins an episode — the closest
  // in time, within a minute.
  const episodes: (FaultRow & { rows: Set<string> })[] = [];
  const at = (value: string | Date) => new Date(value).getTime();
  for (const row of rows) {
    const same = episodes.filter((episode) => !episode.rows.has(row.gmail_connection_id) && episode.fault_class === row.fault_class && episode.code === row.code
      && (episode.resolved_at === null) === (row.resolved_at === null)
      && (row.resolved_at === null || (episode.resolution === row.resolution && episode.source === row.source && Math.abs(at(episode.first_at) - at(row.first_at)) <= 60_000)))
      .sort((a, b) => Math.abs(at(a.first_at) - at(row.first_at)) - Math.abs(at(b.first_at) - at(row.first_at)))[0];
    if (!same) { episodes.push({ ...row, impact: { ...NO_IMPACT, ...(row.impact ?? {}) }, rows: new Set([row.gmail_connection_id]) }); continue; }
    same.rows.add(row.gmail_connection_id);
    const impact = { ...NO_IMPACT, ...(row.impact ?? {}) }, total = same.impact as GmailFaultImpact;
    same.impact = { credential_removed: total.credential_removed || impact.credential_removed === true, active_monitors: total.active_monitors + (impact.active_monitors | 0),
      application_updates_ended: total.application_updates_ended + (impact.application_updates_ended | 0), digests_ended: total.digests_ended + (impact.digests_ended | 0),
      read_consents_ended: total.read_consents_ended + (impact.read_consents_ended | 0) };
    if (at(row.first_at) < at(same.first_at)) same.first_at = row.first_at;
    if (at(row.last_at) > at(same.last_at)) same.last_at = row.last_at;
    same.occurrences = Math.max(same.occurrences, row.occurrences);
    if (row.resolved_at !== null && same.resolved_at !== null && at(row.resolved_at) > at(same.resolved_at)) same.resolved_at = row.resolved_at;
  }
  return episodes
    .sort((a, b) => Number(a.resolved_at !== null) - Number(b.resolved_at !== null) || at(b.last_at) - at(a.last_at))
    .slice(0, limit).map((row) => dto(row, live));
}

/** Application updates of each connection that a Google refusal ended and no new card replaced. */
export async function gmailApplicationUpdatesNeedingNewCard(db: Queryable, connectionIds: readonly string[]): Promise<Map<string, number>> {
  if (!connectionIds.length) return new Map();
  return new Map((await db.query<{ id: string; n: number }>(
    `SELECT c.id,(SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND ${GMAIL_REAUTH_ENDED_SQL}) AS n
       FROM gmail_connections c WHERE c.id=ANY($1::varchar[])`, [connectionIds])).rows.map((row) => [row.id, row.n]));
}
