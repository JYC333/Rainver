import { GMAIL_CONSENT_ID } from "../../plugins/coreDataToolDescriptors.js";
import type { Queryable } from "../../routeUtils/common.js";
import { liveGmailConsentSql } from "./gmailConsentSql.js";

/**
 * The owner's one authorization per mailbox and Project that what is organised
 * from the mail may be the Project's: decisions, facts and conclusions in its
 * documents. It opens no mail to anybody. Searching and reading the original
 * messages is another permission the owner gives on its own
 * (`gmailDelegations.ts`), and an earlier read consent is not one of these.
 *
 * It stands only beside the owner's own reading consent for the same mailbox
 * and Project (`on_demand_read`), which the same authorization writes: ending
 * either ends the sharing, whichever way it is ended.
 */
export const GMAIL_PROJECT_RESULTS_PURPOSE = "project_results" as const;

const LIVE_SQL = liveGmailConsentSql(GMAIL_CONSENT_ID, `='${GMAIL_PROJECT_RESULTS_PURPOSE}'`);

/** The reading consent a sharing consent `g` stands beside. */
export const resultsReadingSql = (g: string) => `EXISTS (SELECT 1 FROM plugin_data_grants reading WHERE reading.space_id=${g}.space_id AND reading.project_id=${g}.project_id AND reading.connection_id=${g}.connection_id
          AND reading.data_owner_user_id=${g}.data_owner_user_id AND reading.plugin_id=${g}.plugin_id AND reading.purpose='on_demand_read' AND reading.status='active' AND reading.connection_generation=${g}.connection_generation)`;

/**
 * Ends the owner's sharing consents whose reading consent is gone, whichever way it went. Asked where a consent of
 * theirs is ended, and again before a new one is written, so allowing reads later never brings an old sharing back.
 */
export async function endOrphanedProjectResults(db: Queryable, input: { spaceId: string; ownerUserId: string }): Promise<void> {
  await db.query(
    `UPDATE plugin_data_grants g SET status='revoked', revoked_at=now(), revoked_by_user_id=$2, updated_at=now()
      WHERE g.space_id=$1 AND g.data_owner_user_id=$2 AND g.plugin_id='${GMAIL_CONSENT_ID}' AND g.purpose='${GMAIL_PROJECT_RESULTS_PURPOSE}' AND g.status='active' AND NOT ${resultsReadingSql("g")}`,
    [input.spaceId, input.ownerUserId]);
}

/** The owner's mailboxes whose organised results this Project may keep now. */
export async function mailboxesSharingResults(db: Queryable, input: { spaceId: string; projectId: string; ownerUserId: string }): Promise<Set<string>> {
  return new Set((await db.query<{ connection_id: string }>(
    `SELECT DISTINCT g.connection_id FROM plugin_data_grants g
       JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id AND c.owner_user_id=g.data_owner_user_id
      WHERE ${LIVE_SQL} AND g.project_id=$3
        AND ${resultsReadingSql("g")}`, [input.spaceId, input.ownerUserId, input.projectId],
  )).rows.map(row => row.connection_id));
}

/**
 * Holds what the owners of its mailboxes allow this Project as it is until the caller's transaction ends: an
 * authorization changed first is seen by every later look at it, one changed later waits for the writes made on it.
 * The caller holds the Project; the order is an authorization's own — the connection, then its consents, then whatever
 * row of the Project's the caller takes next.
 */
export async function lockProjectMailConsents(db: Queryable, spaceId: string, projectId: string): Promise<void> {
  const consents = `plugin_data_grants WHERE space_id=$1 AND project_id=$2 AND plugin_id='${GMAIL_CONSENT_ID}' AND connection_id IS NOT NULL AND status='active'`;
  await db.query(`SELECT id FROM gmail_connections WHERE space_id=$1 AND id IN (SELECT connection_id FROM ${consents}) ORDER BY id FOR SHARE`, [spaceId, projectId]);
  await db.query(`SELECT id FROM ${consents} ORDER BY id FOR SHARE`, [spaceId, projectId]);
}

/** Every mailbox the person has here now. */
export async function mailboxesOwned(db: Queryable, spaceId: string, ownerUserId: string): Promise<string[]> {
  return (await db.query<{ id: string }>(`SELECT id FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 ORDER BY id`, [spaceId, ownerUserId])).rows.map(row => row.id);
}

/** The mailbox each consent was given for; ended consents still say which one it was. */
export async function mailboxesOfConsents(db: Queryable, spaceId: string, grantIds: readonly string[]): Promise<Map<string, string>> {
  if (!grantIds.length) return new Map();
  return new Map((await db.query<{ id: string; connection_id: string }>(
    `SELECT id, connection_id FROM plugin_data_grants WHERE space_id=$1 AND id=ANY($2::varchar[]) AND connection_id IS NOT NULL
     UNION ALL SELECT id, gmail_connection_id FROM gmail_read_delegations WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, [...new Set(grantIds)]],
  )).rows.map(row => [row.id, row.connection_id]));
}

/** What follows an authorization in the Project it was given for (`setProjectResultRelease`, at composition). */
export type ProjectResultRelease = (db: Queryable, input: { spaceId: string; projectId: string; ownerUserId: string; connectionIds: readonly string[] }) => Promise<void>;
let release: ProjectResultRelease | null = null;
export function setProjectResultRelease(next: ProjectResultRelease): void { release = next; }

/**
 * Records the owner's authorization, once per mailbox and Project, and lets what waited on it go on. The caller holds
 * the Project and the connection, and has checked that this is the owner's own decision.
 */
export async function allowProjectResults(db: Queryable, input: { spaceId: string; projectId: string; ownerUserId: string; connectionId: string },
  create: (purpose: typeof GMAIL_PROJECT_RESULTS_PURPOSE) => Promise<string>): Promise<void> {
  if (!(await mailboxesSharingResults(db, input)).has(input.connectionId)) {
    await db.query(
      `UPDATE plugin_data_grants SET status='revoked', revoked_at=now(), revoked_by_user_id=$4, updated_at=now()
        WHERE space_id=$1 AND project_id=$2 AND connection_id=$3 AND data_owner_user_id=$4 AND plugin_id='${GMAIL_CONSENT_ID}' AND purpose='${GMAIL_PROJECT_RESULTS_PURPOSE}' AND status='active'`,
      [input.spaceId, input.projectId, input.connectionId, input.ownerUserId],
    );
    await create(GMAIL_PROJECT_RESULTS_PURPOSE);
  }
  await release?.(db, { spaceId: input.spaceId, projectId: input.projectId, ownerUserId: input.ownerUserId, connectionIds: [input.connectionId] });
}
