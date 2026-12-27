import { gmailLockedNow, lockGmailOwner } from "./gmailOwnerLock.js";
export { gmailLockedNow, lockGmailOwner } from "./gmailOwnerLock.js";
/**
 * Canonical writer of `gmail_connections` and their `gmail_oauth` credentials.
 * One private credential per owner and Google subject. Space rows retain the
 * connection IDs used by rules, consents, and audit history.
 *
 * Generation rule: +1 on connect, reconnect, credential replacement, reauth
 * transition and disconnect. A refresh or revocation settles only against the
 * generation it started from, so a late one cannot resurrect a connection.
 *
 * Lock order (every Gmail transaction that writes or admits a send): active
 * person (`lockActivePerson`, or the operation core's actor pin) → the owner
 * mutex (`lockGmailOwner`, a transaction advisory lock that exists
 * even when the owner has no attempt or connection row yet) → attempt rows →
 * connection row → credential row. Start, consume, install, disconnect, forget,
 * every refresh step and both pre-send admissions take it, so these writers are
 * serialized per owner and no connection row is locked before it.
 * Writers that end consents (`endGmailAgentReadGrants`) do so after the
 * connection row. A consent approval takes no mutex: it holds the connection
 * `FOR SHARE` after its Run and before the request row
 * (`lockGmailConsentConnection`), so it never waits on what a writer takes
 * after the connection.
 *
 * No remote revocation. Google revokes per grant (client + account), so a
 * revoke sent for one connection can also cut a newer attempt's freshly
 * exchanged tokens, and no local lock
 * or timer can prove when Google stopped processing it. The MVP therefore never
 * revokes automatically: a disconnect removes local authority only
 * (`remote_revocation: not_requested`) and the person revokes Rainver in their
 * Google Account (`GMAIL_MANUAL_REVOCATION_URL`).
 *
 * Clock rule: every attempt deadline (state expiry, install window) is judged
 * against `gmailLockedNow` — one `clock_timestamp()` read after the mutex and
 * the attempt row are held — never `now()`, which is the transaction's start
 * and can predate a long lock wait. Consumption records that same instant.
 */
import { randomUUID } from "node:crypto";
import { listGmailAgentReadGrants } from "./gmailAgentReadGrants.js";
import { endGmailAgentReadGrants } from "./gmailGrantRevocation.js";
import { GMAIL_MANUAL_REVOCATION_URL, type GmailConnection } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import type { Pool } from "../../../db/pool.js";
import { lockActivePerson } from "../../access/activePerson.js";
import type { Queryable } from "../../routeUtils/common.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../../providers/secretRefCrypto.js";
import { hidden, OperationRefusal } from "../../systemActions/operations/errors.js";
import { decryptGmailOAuthSecret, encryptGmailOAuthSecret } from "./gmailCredentialCrypto.js";
import { resumeGmailSyncAfterReconnect } from "./gmailSyncRequests.js";
import { gmailApplicationUpdatesNeedingNewCard, gmailFaultImpact, listGmailConnectionFaults, recordGmailConnectionFault, resolveGmailConnectionFaults } from "./gmailConnectionFaults.js";

export const GMAIL_CREDENTIAL_TYPE = "gmail_oauth" as const;
/**
 * A consumed attempt stays installable for 10 minutes after consumption: SQL predicate on
 * `gmail_oauth_attempts`, where `nowParam` is the placeholder bound to `gmailLockedNow`.
 */
export const gmailInstallWindowSql = (nowParam: string) => `consumed_at > ${nowParam}::timestamptz - interval '10 minutes'`;

export interface GmailConnectionRow {
  id: string;
  space_id: string;
  owner_user_id: string;
  google_subject: string;
  mailbox_email: string;
  credential_id: string | null;
  status: "active" | "reauth_required" | "disconnected";
  generation: number;
  granted_scopes: string[];
  last_error_class: GmailConnection["last_error_class"];
  connected_at: string | Date;
  disconnected_at: string | Date | null;
  agent_read_enabled: boolean;
  updated_at: string | Date;
}

const iso = (value: string | Date) => new Date(value).toISOString();
export function gmailConnectionDto(row: GmailConnectionRow, agentReadGrants: GmailConnection["agent_read_grants"] = []): GmailConnection {
  return {
    id: row.id,
    mailbox_email: row.mailbox_email,
    status: row.status,
    granted_scopes: [...row.granted_scopes],
    last_error_class: row.last_error_class,
    connected_at: iso(row.connected_at),
    disconnected_at: row.disconnected_at ? iso(row.disconnected_at) : null,
    agent_read_enabled: row.agent_read_enabled === true,
    agent_read_grants: row.status === "active" && row.agent_read_enabled === true ? agentReadGrants : [],
    updated_at: iso(row.updated_at),
  };
}

export async function listGmailConnections(db: Queryable, identity: { spaceId: string; userId: string }): Promise<GmailConnection[]> {
  const rows = await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 ORDER BY created_at, id LIMIT 100`,
    [identity.spaceId, identity.userId],
  );
  const grants = await listGmailAgentReadGrants(db, identity);
  // Active read delegations per mailbox (ADR 0035 §4); a Project's name only while the owner still reads it.
  const { canReadProject } = await import("../../projects/access.js");
  const delegations = (await db.query<{ id: string; gmail_connection_id: string; project_id: string; project_name: string; grantee_name: string; query_scope: string | null; read_count: number; last_used_at: Date | string | null; created_at: Date | string }>(
    `SELECT d.id,d.gmail_connection_id,d.project_id,p.name AS project_name,COALESCE(u.display_name, CASE WHEN d.member_user_ids IS NULL THEN 'Current and future Project members' ELSE 'Project members when shared' END) AS grantee_name,d.query_scope,d.read_count,d.last_used_at,d.created_at
       FROM gmail_read_delegations d JOIN projects p ON p.id=d.project_id AND p.space_id=d.space_id LEFT JOIN users u ON u.id=d.grantee_user_id
      WHERE d.space_id=$1 AND d.owner_user_id=$2 AND d.status='active' ORDER BY d.created_at,d.id LIMIT 500`, [identity.spaceId, identity.userId])).rows;
  const byConnection = new Map<string, NonNullable<GmailConnection["read_delegations"]>>();
  for (const row of delegations) {
    const list = byConnection.get(row.gmail_connection_id) ?? [];
    list.push({ delegation_id: row.id, project_id: row.project_id, project_name: await canReadProject(db, identity.spaceId, row.project_id, identity.userId) ? row.project_name.slice(0, 512) : null,
      grantee_name: row.grantee_name.slice(0, 200), query_scope: row.query_scope, read_count: row.read_count,
      last_used_at: row.last_used_at ? new Date(row.last_used_at).toISOString() : null, created_at: new Date(row.created_at).toISOString() });
    byConnection.set(row.gmail_connection_id, list);
  }
  // The owner's fault history and what a refusal left for them to restart (`gmailConnectionFaults.ts`).
  const ids = rows.rows.map((row) => row.id);
  const faults = await listGmailConnectionFaults(db, ids);
  const owed = await gmailApplicationUpdatesNeedingNewCard(db, ids);
  return rows.rows.map((row) => ({ ...gmailConnectionDto(row, grants.get(row.id) ?? []), read_delegations: row.status === "active" ? byConnection.get(row.id) ?? [] : [],
    faults: faults.get(row.id) ?? [], application_updates_need_new_card: owed.get(row.id) ?? 0 }));
}

/**
 * Locks the owner's consumed attempt (after the mutex), then reads the actual time once and
 * returns the row with that instant only if the attempt is still inside its install window.
 */
export async function lockConsumedGmailAttempt(db: Queryable, identity: { spaceId: string; userId: string }, attemptId: string, mode: "UPDATE" | "SHARE") {
  const row = (await db.query<{ reconnect_connection_id: string | null; reconnect_generation: number | null }>(
    `SELECT reconnect_connection_id,reconnect_generation FROM gmail_oauth_attempts
      WHERE id=$1 AND user_id=$2 AND space_id=$3 AND consumed_at IS NOT NULL FOR ${mode === "UPDATE" ? "UPDATE" : "SHARE"}`,
    [attemptId, identity.userId, identity.spaceId],
  )).rows[0];
  if (!row) return null;
  const now = await gmailLockedNow(db);
  const live = await db.query(`SELECT 1 FROM gmail_oauth_attempts WHERE id=$1 AND ${gmailInstallWindowSql("$2")}`, [attemptId, now]);
  return live.rows.length ? { ...row, now } : null;
}

/** Locks the owner's connection; another person's (or a vanished) row is the hidden 404. */
export async function lockOwnedGmailConnection(db: Queryable, identity: { spaceId: string; userId: string }, connectionId: string): Promise<GmailConnectionRow> {
  const row = (await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR UPDATE`,
    [connectionId, identity.spaceId, identity.userId],
  )).rows[0];
  if (!row) throw hidden();
  return row;
}

/**
 * Reads and decrypts an active connection's credential. The resolver refuses
 * unless type, owner and connection link all match; an owner-deleted
 * credential (`owner_user_id` NULL) never resolves.
 */
export async function readGmailCredentialIn(db: Queryable, config: ServerConfig, connection: Pick<GmailConnectionRow, "id" | "space_id" | "owner_user_id" | "credential_id">, lock = false) {
  if (!connection.credential_id) return null;
  const row = (await db.query<{ id: string; secret_ref: string; gmail_binding_id: string | null; oauth_refresh: unknown }>(
    `SELECT id,secret_ref,gmail_binding_id,metadata_json->'oauth_refresh' AS oauth_refresh FROM credentials
      WHERE id=$1 AND credential_type=$2 AND owner_user_id=$3 AND (space_id IS NULL OR space_id=$4) ${lock ? "FOR UPDATE" : ""}`,
    [connection.credential_id, GMAIL_CREDENTIAL_TYPE, connection.owner_user_id, connection.space_id],
  )).rows[0];
  if (!row) return null;
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  const bindingId = row.gmail_binding_id ?? connection.id;
  return {
    credentialId: row.id,
    bindingId,
    secret: decryptGmailOAuthSecret(row.secret_ref, masterKey, { credentialId: row.id, connectionId: bindingId }),
    refreshState: row.oauth_refresh,
  };
}

/** Rows for one personal mailbox, locked together before changing its credential. */
async function lockMailboxConnections(db: Queryable, userId: string, subject: string): Promise<GmailConnectionRow[]> {
  return (await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE owner_user_id=$1 AND google_subject=$2 ORDER BY id FOR UPDATE`,
    [userId, subject],
  )).rows;
}

/** Enabling a Project reuses the account credential, retaining any previous scoped ID. */
export async function enableGmailSpaceConnection(db: Queryable, mailbox: GmailConnectionRow, spaceId: string): Promise<GmailConnectionRow> {
  if (mailbox.status !== "active" || !mailbox.credential_id) throw new OperationRefusal(409, "sources", "Reconnect this Gmail account before granting access.");
  return (await db.query<GmailConnectionRow>(
    `INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,
       granted_scopes,agent_read_enabled,agent_read_enabled_at,connected_at,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'active',1,$7::jsonb,true,now(),$8,now(),now())
     ON CONFLICT (space_id,owner_user_id,google_subject) DO UPDATE SET
       credential_id=EXCLUDED.credential_id,status='active',agent_read_enabled=true,
       agent_read_enabled_at=CASE WHEN gmail_connections.agent_read_enabled THEN gmail_connections.agent_read_enabled_at ELSE now() END,
       generation=CASE WHEN gmail_connections.credential_id=EXCLUDED.credential_id THEN gmail_connections.generation ELSE gmail_connections.generation+1 END,
       granted_scopes=EXCLUDED.granted_scopes,mailbox_email=EXCLUDED.mailbox_email,
       connected_at=EXCLUDED.connected_at,disconnected_at=NULL,last_error_class=NULL,updated_at=now()
     RETURNING *`,
    [randomUUID(), spaceId, mailbox.owner_user_id, mailbox.google_subject, mailbox.mailbox_email,
      mailbox.credential_id, JSON.stringify(mailbox.granted_scopes), mailbox.connected_at],
  )).rows[0]!;
}

/**
 * Transition every still-active scope sharing this mailbox credential together. A Google refusal is written to each row's
 * fault history first, with what it is about to stop; a disconnect closes the rows' open faults (`gmailConnectionFaults.ts`).
 */
export async function changeGmailMailboxStatus(db: Queryable, row: GmailConnectionRow,
  change: { status: "reauth_required"; error: "invalid_grant" | "scope"; code?: "gmail_scope_missing" | "gmail_scope_excess" } | { status: "disconnected" }): Promise<number> {
  const siblings = await lockMailboxConnections(db, row.owner_user_id, row.google_subject);
  const affected = siblings.filter(item => item.status !== "disconnected").map(item => item.id);
  if (change.status === "reauth_required") {
    await recordGmailConnectionFault(db, siblings.filter(item => item.status === "active").map(item => item.id), {
      faultClass: change.error === "invalid_grant" ? "authorization_revoked" : "scope_changed",
      code: change.error === "invalid_grant" ? "gmail_invalid_grant" : change.code ?? "gmail_scope_missing",
      source: "token_refresh", impact: (connectionId) => gmailFaultImpact(db, connectionId),
    });
  } else {
    await resolveGmailConnectionFaults(db, affected, "disconnected");
  }
  const changed = (await db.query<{ id: string; generation: number; space_id: string }>(
    `UPDATE gmail_connections SET status=$2::varchar,credential_id=NULL,generation=generation+1,last_error_class=$3,
       agent_read_enabled=CASE WHEN $2::varchar='disconnected' THEN false ELSE agent_read_enabled END,
       disconnected_at=CASE WHEN $2::varchar='disconnected' THEN now() ELSE disconnected_at END,updated_at=now()
      WHERE id=ANY($1::varchar[]) RETURNING id,generation,space_id`,
    [affected, change.status, change.status === "reauth_required" ? change.error : null],
  )).rows;
  const credentials = [...new Set(siblings.flatMap(item => item.credential_id ? [item.credential_id] : []))];
  await db.query(`DELETE FROM credentials WHERE id=ANY($1::varchar[]) AND credential_type=$2 AND owner_user_id=$3`,
    [credentials, GMAIL_CREDENTIAL_TYPE, row.owner_user_id]);
  for (const item of changed) {
    await endGmailAgentReadGrants(db, { spaceId: item.space_id, ownerUserId: row.owner_user_id, connectionId: item.id,
      reason: change.status === "reauth_required" ? "gmail_reauth_required" : undefined, ownerStopped: change.status === "disconnected", connectionLost: true });
  }
  return changed.find(item => item.id === row.id)!.generation;
}

export type GmailInstallRefusal = "gmail_account_mismatch" | "gmail_refresh_token_missing" | "gmail_connection_unavailable" | "gmail_oauth_superseded";

/**
 * Installs a completed OAuth grant in one transaction after current-authority
 * checks: active person and Space membership, the reconnect target still the
 * caller's own, and the proven Google subject. Same subject → the same row
 * (a new credential replaces the old one; an absent refresh token keeps the
 * existing one only for this proven account). Another subject → another row;
 * a reconnect never moves a row to a different account.
 *
 * The consumed attempt must still exist (a disconnect, or another attempt's
 * install, deletes it → `gmail_oauth_superseded`), and a reconnect's target must
 * still be at the generation recorded at start. A successful install deletes
 * the owner's other attempts in the Space. A refused install stores nothing;
 * its fresh tokens are discarded, never revoked (see the module header).
 */
export async function installGmailConnection(pool: Pool, config: ServerConfig, input: {
  spaceId: string;
  userId: string;
  attemptId: string;
  reconnectConnectionId: string | null;
  reconnectGeneration: number | null;
  googleSubject: string;
  mailboxEmail: string;
  scopes: string[];
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken: string | null;
}): Promise<{ ok: true; connectionId: string } | { ok: false; code: GmailInstallRefusal }> {
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      await lockActivePerson(client, input.spaceId, input.userId);
    } catch {
      await client.query("ROLLBACK");
      return { ok: false, code: "gmail_connection_unavailable" };
    }
    const identity = { spaceId: input.spaceId, userId: input.userId };
    const refuse = async (code: GmailInstallRefusal) => { await client.query("ROLLBACK"); return { ok: false as const, code }; };
    await lockGmailOwner(client, identity);
    // A consumed attempt older than the install window is a stalled callback; never install it.
    const attempt = await lockConsumedGmailAttempt(client, identity, input.attemptId, "UPDATE");
    if (!attempt || attempt.reconnect_connection_id !== input.reconnectConnectionId || attempt.reconnect_generation !== input.reconnectGeneration) return refuse("gmail_oauth_superseded");
    const siblings = await lockMailboxConnections(client, identity.userId, input.googleSubject);
    let row = siblings.find(item => item.space_id === identity.spaceId);
    if (input.reconnectConnectionId) {
      const reconnect = (await client.query<GmailConnectionRow>(
        `SELECT * FROM gmail_connections WHERE id=$1 AND owner_user_id=$2`,
        [input.reconnectConnectionId, identity.userId],
      )).rows[0];
      if (!reconnect) return refuse("gmail_connection_unavailable");
      if (reconnect.google_subject !== input.googleSubject) return refuse("gmail_account_mismatch");
      if (reconnect.generation !== input.reconnectGeneration) return refuse("gmail_oauth_superseded");
      row ??= reconnect;
    }
    const existing = siblings.find(item => item.status === "active");
    const previous = existing ? await readGmailCredentialIn(client, config, existing, true).catch(() => null) : null;
    const refreshToken = input.refreshToken ?? previous?.secret.refresh_token ?? null;
    if (!refreshToken) return refuse("gmail_refresh_token_missing");

    const connectionId = row?.id ?? randomUUID();
    const credentialId = randomUUID();
    const now = attempt.now;
    const secretRef = encryptGmailOAuthSecret({
      refresh_token: refreshToken,
      access_token: input.accessToken,
      access_token_expires_at: input.accessTokenExpiresAt,
    }, masterKey, { credentialId, connectionId });
    await client.query(
      `INSERT INTO credentials (id,owner_user_id,gmail_binding_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,'Gmail read-only connection',$4,$5,$6::jsonb,'{}'::jsonb,$7,$7)`,
      [credentialId, identity.userId, connectionId, GMAIL_CREDENTIAL_TYPE, secretRef, JSON.stringify(input.scopes), now],
    );
    const renewed = siblings.filter(item => item.id === row?.id || item.status !== "disconnected");
    if (renewed.length) {
      await client.query(
        `UPDATE gmail_connections SET credential_id=$2,status='active',generation=generation+1,granted_scopes=$3::jsonb,
           mailbox_email=$4,last_error_class=NULL,connected_at=$5,disconnected_at=NULL,updated_at=$5,
           -- Connecting again after a disconnect is a new connection, which allows the owner's own reads; one Google refused keeps the owner's switch.
           agent_read_enabled=agent_read_enabled OR status='disconnected',
           agent_read_enabled_at=CASE WHEN status='disconnected' THEN $5 ELSE agent_read_enabled_at END
         WHERE id=ANY($1::varchar[])`,
        [renewed.map(item => item.id), credentialId, JSON.stringify(input.scopes), input.mailboxEmail, now],
      );
      await client.query(`DELETE FROM credentials WHERE id=ANY($1::varchar[]) AND credential_type=$2 AND owner_user_id=$3`,
        [[...new Set(renewed.flatMap(item => item.credential_id ? [item.credential_id] : []))], GMAIL_CREDENTIAL_TYPE, identity.userId]);
      for (const item of renewed) {
        await endGmailAgentReadGrants(client, { spaceId: item.space_id, ownerUserId: identity.userId, connectionId: item.id });
        await resumeGmailSyncAfterReconnect(client, item.id);
        // The same account is back: the Project rules waiting for it resume on their offers once reads are on (ADR 0040 §4).
        if (item.agent_read_enabled || item.status === "disconnected") {
          const { resumeProjectRulesOnConnection } = await import("./gmailProjectRules.js");
          await resumeProjectRulesOnConnection(client, config, item.id);
        }
      }
      // The owner signed in again: what was open ends here, and stays in the history as recovered by hand.
      await resolveGmailConnectionFaults(client, renewed.map(item => item.id), "reconnected");
    }
    if (!row) {
      await client.query(
        `INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,
           granted_scopes,last_error_class,connected_at,disconnected_at,created_at,updated_at,agent_read_enabled,agent_read_enabled_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active',1,$7::jsonb,NULL,$8,NULL,$8,$8,true,$8)`,
        [connectionId, identity.spaceId, identity.userId, input.googleSubject, input.mailboxEmail, credentialId, JSON.stringify(input.scopes), now],
      );
    }
    // A connection has one credential lifecycle across Spaces.
    await client.query(`DELETE FROM gmail_oauth_attempts WHERE user_id=$1`, [identity.userId]);
    await client.query("COMMIT");
    return { ok: true, connectionId };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // A concurrent first connect of the same account won the unique key.
    if ((error as { code?: string }).code === "23505") return { ok: false, code: "gmail_connection_unavailable" };
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Disconnect, inside the operation transaction (every entry shares it): no
 * further admission (generation +1, status `disconnected`), the credential row
 * — refresh and access token — deleted, and the owner's OAuth attempts in this
 * Space deleted so no paused callback can reinstall. Nothing is sent to Google:
 * the receipt says `remote_revocation: not_requested` and where the person can
 * revoke the grant themselves. A same-key replay returns that receipt.
 */
export async function disconnectGmailConnectionIn(db: Queryable, identity: { spaceId: string; userId: string }, connectionId: string) {
  await lockGmailOwner(db, identity);
  const row = await lockOwnedGmailConnection(db, identity, connectionId);
  if (row.status === "disconnected") throw new OperationRefusal(409, "sources", "This Gmail connection is already disconnected.", { code: "gmail_connection_disconnected" });
  await db.query(`DELETE FROM gmail_oauth_attempts WHERE user_id=$1`, [identity.userId]);
  const generation = await changeGmailMailboxStatus(db, row, { status: "disconnected" });
  return {
    connection_id: row.id, space_id: row.space_id, status: "disconnected" as const, generation,
    remote_revocation: "not_requested" as const, manual_revocation_url: GMAIL_MANUAL_REVOCATION_URL,
  };
}

/**
 * Deletes a connection that holds no credential (disconnected or reauth-required); an active one must be
 * disconnected first. Deleting the row cascades to its reconnect attempts, thread selections, monitor
 * rules (and their matches), personal digests and mailbox sync state; Project rules on it end and are detached first
 * (`detachProjectRulesFromForgottenMailbox`). Its Agent-read consents and their approved requests
 * stay as ended history (ADR 0033): they name the connection only as a snapshot, so they never block the
 * deletion and never admit again; anything still active or pending ends first.
 */
export async function forgetGmailConnectionIn(db: Queryable, identity: { spaceId: string; userId: string }, connectionId: string) {
  await lockGmailOwner(db, identity);
  const row = await lockOwnedGmailConnection(db, identity, connectionId);
  const siblings = await lockMailboxConnections(db, identity.userId, row.google_subject);
  if (siblings.some(item => item.credential_id)) throw new OperationRefusal(409, "sources", "Disconnect this Gmail connection before forgetting it.", { code: "gmail_connection_active" });
  for (const item of siblings) {
    // Forgetting is the owner's deliberate end of this mailbox: its standing Project offers end with it, and the Project
    // rules on them wait for an editor under a new offer instead of for a reconnect that can no longer come (ADR 0040 §4).
    await endGmailAgentReadGrants(db, { spaceId: item.space_id, ownerUserId: identity.userId, connectionId: item.id, ownerStopped: true });
  }
  // The Project's rules on it end and stay as the Project's record, detached from the row, their copies of the owner's
  // mail gone (ADR 0040 §4); everything else of the mailbox — personal rules included — goes with the row.
  const { detachProjectRulesFromForgottenMailbox } = await import("./gmailProjectRules.js");
  await detachProjectRulesFromForgottenMailbox(db, siblings.map(item => item.id));
  await db.query(`DELETE FROM gmail_connections WHERE id=ANY($1::varchar[])`, [siblings.map(item => item.id)]);
  return { connection_id: row.id, space_id: row.space_id, forgotten: true as const };
}

/**
 * The owner's opt-in for on-demand Agent reads (ADR 0032), under the same
 * person → mutex → connection `FOR UPDATE` order as every connection writer.
 * Turning it off removes the tool from new Runs and refuses every later read
 * and release, also in a Run already holding a consent. Only an active
 * connection can be opted in.
 */
export async function setGmailAgentReadIn(db: Queryable, identity: { spaceId: string; userId: string }, connectionId: string, enabled: boolean, config?: ServerConfig) {
  const row = await lockOwnedGmailConnection(db, identity, connectionId);
  if (enabled && row.status !== "active") throw new OperationRefusal(409, "sources", "Reconnect this Gmail account before allowing Agent reads.", { code: "gmail_connection_inactive" });
  await db.query(`UPDATE gmail_connections SET agent_read_enabled=$2,agent_read_enabled_at=CASE WHEN $2 AND NOT agent_read_enabled THEN now() ELSE agent_read_enabled_at END,updated_at=now() WHERE id=$1`, [row.id, enabled]);
  // Turning reads off ends every Project consent on this mailbox; turning them on again restores none (ADR 0033).
  if (!enabled) await endGmailAgentReadGrants(db, { spaceId: identity.spaceId, ownerUserId: identity.userId, connectionId: row.id, ownerStopped: true });
  // Reads on again after a reconnect: the Project rules that waited for this mailbox resume on their still-live offers.
  else if (!row.agent_read_enabled && config) {
    const { resumeProjectRulesOnConnection } = await import("./gmailProjectRules.js");
    await resumeProjectRulesOnConnection(db, config, row.id);
  }
  return { connection_id: row.id, space_id: identity.spaceId, agent_read_enabled: enabled };
}
