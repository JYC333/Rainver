import { projectReadAccessSql } from "../../access/contentAccessSql.js";

/**
 * Whether the owner's Project consent `g` (joined with its live connection `c`) still admits, for a
 * consent id and purpose: active, unexpired, given by the owner, the connection active, opted in and at
 * the bound generation, the owner an active person of the Space who still reads the Project. `space` and
 * `owner` are SQL expressions (by default the parameters `$1` and `$2`). Shared by on-demand reads and scheduled digests (`gmailDigests.ts`).
 */
export function liveGmailConsentSql(consentId: string, purposeSql: string, space = "$1", owner = "$2"): string {
  return `g.space_id=${space} AND g.plugin_id='${consentId}' AND g.toolset='read' AND g.data_class='sensitive' AND g.scope='project'
  AND g.purpose ${purposeSql} AND g.status='active' AND (g.expires_at IS NULL OR g.expires_at>now())
  AND g.data_owner_user_id=${owner} AND g.granted_by_user_id=${owner}
  AND c.status='active' AND c.agent_read_enabled AND c.generation=g.connection_generation
  AND EXISTS (SELECT 1 FROM users owner_user JOIN space_memberships owner_member ON owner_member.user_id=owner_user.id AND owner_member.space_id=g.space_id AND owner_member.status='active'
               WHERE owner_user.id=g.data_owner_user_id AND owner_user.status='active')
  AND ${projectReadAccessSql("g.space_id", "g.project_id", "g.data_owner_user_id")}`;
}
