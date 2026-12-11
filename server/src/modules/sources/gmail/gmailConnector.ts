import type { GmailConnectorState, GmailProjectAccessChange } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { PluginDataGrantRepository } from "../../plugins/dataGrantRepository.js";
import { assertProjectReadableLocked } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { hidden, OperationRefusal } from "../../systemActions/operations/errors.js";
import { endGmailAgentReadGrants, GMAIL_AGENT_READ_PURPOSE, GMAIL_CONSENT_ID } from "./gmailAgentReadGrants.js";
import { enableGmailSpaceConnection, gmailConnectionDto, lockGmailOwner, type GmailConnectionRow } from "./gmailConnections.js";
import { grantGmailReadDelegation } from "./gmailDelegations.js";

/** Account metadata and only the Projects the signed-in mailbox owner can read. */
export async function gmailConnectorState(db: Queryable, config: ServerConfig, userId: string): Promise<GmailConnectorState> {
  const projects = (await db.query<GmailConnectorState["projects"][number]>(
    `SELECT p.id,p.space_id,p.name,s.name AS space_name
       FROM projects p JOIN spaces s ON s.id=p.space_id
       JOIN space_memberships m ON m.space_id=p.space_id AND m.user_id=$1 AND m.status='active'
      WHERE p.status='active' AND ${projectReadAccessSql("p.space_id", "p.id", "$1")}
      ORDER BY s.name,s.id,p.name,p.id`, [userId],
  )).rows;
  const rows = (await db.query<GmailConnectionRow>(
    `SELECT DISTINCT ON (google_subject) * FROM gmail_connections
      WHERE owner_user_id=$1
      ORDER BY google_subject, (status='active') DESC, (status='reauth_required') DESC, created_at,id`, [userId],
  )).rows;
  const grants = (await db.query<{ google_subject: string; project_id: string; shared: boolean }>(
    `SELECT c.google_subject,g.project_id,false AS shared
       FROM plugin_data_grants g JOIN gmail_connections c ON c.id=g.connection_id AND c.space_id=g.space_id
      WHERE c.owner_user_id=$1 AND g.data_owner_user_id=$1 AND g.granted_by_user_id=$1
        AND g.plugin_id=$2 AND g.purpose=$4 AND g.scope='project' AND g.data_class='sensitive' AND g.toolset='read'
        AND g.status='active' AND (g.expires_at IS NULL OR g.expires_at>now())
        AND c.status='active' AND c.agent_read_enabled AND c.generation=g.connection_generation
        AND g.project_id=ANY($3::varchar[])
     UNION
     SELECT c.google_subject,d.project_id,true AS shared
       FROM gmail_read_delegations d JOIN gmail_connections c
         ON c.id=d.gmail_connection_id AND c.space_id=d.space_id AND c.owner_user_id=d.owner_user_id
      WHERE c.owner_user_id=$1 AND d.grantee_user_id IS NULL AND d.status='active'
        AND c.status='active' AND c.agent_read_enabled AND c.generation=d.connection_generation
        AND d.project_id=ANY($3::varchar[])`,
    [userId, GMAIL_CONSENT_ID, projects.map(project => project.id), GMAIL_AGENT_READ_PURPOSE],
  )).rows;
  const byMailbox = new Map<string, { shared: Set<string>; personal: Set<string> }>();
  for (const row of grants) {
    const ids = byMailbox.get(row.google_subject) ?? { shared: new Set<string>(), personal: new Set<string>() };
    (row.shared ? ids.shared : ids.personal).add(row.project_id);
    byMailbox.set(row.google_subject, ids);
  }
  return { owner_user_id: userId, configured: config.gmailOAuth !== null, projects, mailboxes: rows.map(row => {
    const ids = byMailbox.get(row.google_subject);
    return {
      connection: gmailConnectionDto(row),
      project_ids: [...(ids?.shared ?? [])],
      owner_only_project_ids: [...(ids?.personal ?? [])].filter(id => !ids?.shared.has(id)),
    };
  }) };
}

export async function lockOwnedGmailMailbox(db: Queryable, userId: string, connectionId: string) {
  const mailbox = (await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE id=$1 AND owner_user_id=$2 FOR UPDATE`,
    [connectionId, userId],
  )).rows[0];
  if (!mailbox) throw hidden();
  return mailbox;
}

export function assertGmailMailboxVersion(mailbox: GmailConnectionRow, connectedAt: string) {
  if (new Date(mailbox.connected_at).toISOString() !== connectedAt) {
    throw new OperationRefusal(409, "sources", "The Gmail connection changed. Refresh before changing its settings.", { code: "gmail_connection_changed" });
  }
}

/** A single explicit owner submission across Projects. Changes are atomic and safe to retry. */
export async function changeGmailProjectAccess(db: Queryable, config: ServerConfig, userId: string, connectionId: string, input: GmailProjectAccessChange) {
  const allow = new Set(input.allow);
  const ids = [...new Set([...input.allow, ...input.revoke])].sort();
  const targets = (await db.query<{ id: string; space_id: string }>(
    `SELECT id,space_id FROM projects WHERE id=ANY($1::varchar[]) ORDER BY id`, [ids],
  )).rows;
  if (targets.length !== ids.length) throw hidden();

  // Taking the Project locks before the mailbox keeps the membership writer
  // serialized with grants to current members and matches the read release order.
  for (const project of targets) {
    const locked = await db.query(`SELECT 1 FROM projects WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE`, [project.id]);
    if (!locked.rows.length) throw hidden();
  }
  for (const spaceId of [...new Set(targets.map(project => project.space_id))].sort()) await lockActivePerson(db, spaceId, userId);
  for (const project of targets) await assertProjectReadableLocked(db, project.space_id, project.id, userId);
  await lockGmailOwner(db, { userId });
  const mailbox = await lockOwnedGmailMailbox(db, userId, connectionId);
  assertGmailMailboxVersion(mailbox, input.connected_at);
  if (allow.size && mailbox.status !== "active") {
    throw new OperationRefusal(409, "sources", "Reconnect this Gmail account before granting access.", { code: "gmail_connection_inactive" });
  }
  const repo = new PluginDataGrantRepository(db, config);
  const scopes = new Map<string, GmailConnectionRow>();
  for (const project of targets) {
    if (allow.has(project.id)) {
      let binding = scopes.get(project.space_id);
      if (!binding) {
        binding = await enableGmailSpaceConnection(db, mailbox, project.space_id);
        scopes.set(project.space_id, binding);
      }
      const current = await db.query(`SELECT id FROM plugin_data_grants WHERE space_id=$1 AND project_id=$2 AND connection_id=$3
        AND data_owner_user_id=$4 AND plugin_id=$5 AND scope='project' AND purpose=$6 AND status='active'
        AND granted_by_user_id=$4 AND connection_generation=$7 AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE`,
      [project.space_id, project.id, binding.id, userId, GMAIL_CONSENT_ID, GMAIL_AGENT_READ_PURPOSE, binding.generation]);
      if (!current.rows.length) {
        // Retain history and free the unique live slot if a former grant is stale.
        await db.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),revoked_by_user_id=$4,updated_at=now()
          WHERE space_id=$1 AND project_id=$2 AND connection_id=$3 AND data_owner_user_id=$4
            AND plugin_id=$5 AND scope='project' AND purpose=$6 AND status='active'`,
        [project.space_id, project.id, binding.id, userId, GMAIL_CONSENT_ID, GMAIL_AGENT_READ_PURPOSE]);
        await repo.createCoreProjectConsent({ spaceId: project.space_id, userId }, {
          consentId: GMAIL_CONSENT_ID, projectId: project.id, connectionId: binding.id,
          generation: binding.generation, purpose: GMAIL_AGENT_READ_PURPOSE,
        });
      }
      await grantGmailReadDelegation(db, {
        spaceId: project.space_id, userId, projectId: project.id, connectionId: binding.id, generation: binding.generation,
        grant: { proposalId: null, granteeUserId: null, queryScope: null },
      });
    } else {
      const row = (await db.query<{ id: string }>(`SELECT id FROM gmail_connections
        WHERE space_id=$1 AND owner_user_id=$2 AND google_subject=$3 FOR UPDATE`,
      [project.space_id, userId, mailbox.google_subject])).rows[0];
      if (row) await endGmailAgentReadGrants(db, { spaceId: project.space_id, ownerUserId: userId, connectionId: row.id, projectId: project.id });
    }
  }
}
