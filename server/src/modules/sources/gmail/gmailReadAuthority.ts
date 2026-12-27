/**
 * The one authority predicate for every Gmail mail read (`authorizeGmailRead`
 * in the plan): run at admission, as the broker's `authorize` before each
 * physical send (and each hop's credential resolution), and again inside the
 * reader's release transaction that writes the owner-read audit row.
 *
 * Every read is an Agent read on the owner's behalf (ADR 0032; the digest and
 * delegated reads run under it too): the reader's own consent, grant or
 * delegation names the Project, and this predicate is the mailbox side.
 *
 * Lock order, consistent with the Phase 2 writers (person → owner mutex →
 * connection): active person (`lockActivePerson`) → the owner + Space Gmail
 * mutex → the connection row `FOR SHARE`. Disconnect, forget, reconnect,
 * refresh and the Agent-read opt-in take the same mutex, so each of them either
 * commits before a check (which then refuses) or waits until the check's
 * transaction ends.
 *
 * Every row is keyed by the owner: another person's connection — including for
 * a Project owner or Space admin — is the hidden 404.
 */
import { lockActivePerson } from "../../access/activePerson.js";
import type { Queryable } from "../../routeUtils/common.js";
import { type GmailConnectionRow } from "./gmailConnections.js";
import { lockGmailOwner } from "./gmailOwnerLock.js";
import { GmailReadError } from "./gmailReadErrors.js";
import { withGmailReadTransaction, type GmailPageScope } from "./gmailReadDeadline.js";

export { GmailReadError, type GmailReadErrorCode } from "./gmailReadErrors.js";
export { GMAIL_READ_TX_LIMITS, withGmailReadTransaction } from "./gmailReadDeadline.js";

export interface GmailReadTarget {
  spaceId: string;
  ownerUserId: string;
  connectionId: string;
}

/** What admission saw; every later check must see the same generation. */
export interface GmailReadSnapshot extends GmailReadTarget {
  generation: number;
  googleSubject: string;
  mailboxEmail: string;
}

/** Takes the read locks and returns the current rows, or refuses (hidden 404 / 409 for the owner's own changed connection). */
export async function lockGmailReadAuthority(db: Queryable, target: GmailReadTarget): Promise<GmailConnectionRow> {
  try {
    await lockActivePerson(db, target.spaceId, target.ownerUserId);
  } catch {
    throw new GmailReadError(404, "gmail_not_found");
  }
  await lockGmailOwner(db, { spaceId: target.spaceId, userId: target.ownerUserId });
  const connection = (await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [target.connectionId, target.spaceId, target.ownerUserId],
  )).rows[0];
  if (!connection) throw new GmailReadError(404, "gmail_not_found");
  if (connection.status === "reauth_required") throw new GmailReadError(409, "gmail_reauth_required");
  if (connection.status !== "active") throw new GmailReadError(409, "gmail_connection_inactive");
  if (!connection.agent_read_enabled) throw new GmailReadError(409, "gmail_agent_read_unavailable");
  return connection;
}

/** Admission: the locks above, recorded as the snapshot every later step must match. */
export async function admitGmailRead(db: Queryable, target: GmailReadTarget): Promise<GmailReadSnapshot> {
  const connection = await lockGmailReadAuthority(db, target);
  return { ...target, generation: connection.generation, googleSubject: connection.google_subject, mailboxEmail: connection.mailbox_email };
}

/** Same locks, and the connection generation the snapshot depends on has not changed. */
export async function recheckGmailRead(db: Queryable, snapshot: GmailReadSnapshot): Promise<void> {
  const connection = await lockGmailReadAuthority(db, snapshot);
  if (connection.generation !== snapshot.generation) throw new GmailReadError(409, "gmail_connection_changed");
}

/** The broker's per-send `authorize`: its own short bounded transaction; no mail request leaves unless it commits clean. */
export async function authorizeGmailSend(scope: GmailPageScope, snapshot: GmailReadSnapshot, signal?: AbortSignal): Promise<void> {
  await withGmailReadTransaction(scope, (tx) => recheckGmailRead(tx, snapshot), signal);
}
