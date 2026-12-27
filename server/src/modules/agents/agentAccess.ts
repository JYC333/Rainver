import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { agentContentReadable, contentOwnerFromDb } from "../access/contentRowAccess.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";

/**
 * Who may change an Agent — its identity, config, versions and runtime
 * profiles. Its owner may. An unowned Agent is a system-managed one the whole
 * Space runs on (Project Research, source annotation, source post-processing,
 * daily capture reports):
 * reading it is not standing to reconfigure it for everyone, so the Space's
 * owner or admin may. The Assistant is never changed through these paths: its
 * runtime profiles, like its settings, are changed by the one person who
 * configures it (`canConfigureAssistant`). Being a Project writer or Space
 * admin is not enough. `canConfigureLoadedAgent` picks between the two rules.
 */
export async function canChangeAgent(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
): Promise<boolean> {
  const found = await db.query<{ owner_user_id: string | null; agent_kind: string }>(
    `SELECT owner_user_id, agent_kind FROM agents WHERE space_id = $1 AND id = $2 LIMIT 1`,
    [identity.spaceId, agentId],
  );
  const agent = found.rows[0];
  if (!agent || agent.agent_kind === "system_assistant") return false;
  if (agent.owner_user_id !== null) return contentOwnerFromDb(db, identity, "agent", agentId);
  const membership = await db.query<{ role: string }>(
    `SELECT role FROM space_memberships
      WHERE space_id = $1 AND user_id = $2 AND status = 'active'
      LIMIT 1`,
    [identity.spaceId, identity.userId],
  );
  return isSpaceOwnerOrAdmin(membership.rows[0]?.role);
}

/**
 * Who configures a managed Assistant — its soft settings, runtime profiles,
 * system resources, Skills, and agent-scope prompt and workflow versions.
 * There are three Assistants and three answers (plan decision 2):
 * the personal Space's Assistant is its person's; a shared Space's Assistant
 * is the Space creator's, by `spaces.created_by_user_id` and not by role, so
 * another owner/admin does not reconfigure what the creator set; a Project's
 * Assistant is the Project owner's, by `projects.owner_user_id`. Nothing
 * transfers or takes over this authority.
 */
export async function canConfigureAssistant(
  db: Queryable,
  identity: SpaceUserIdentity,
  target: { projectId: string | null },
): Promise<boolean> {
  if (target.projectId) {
    const project = await db.query<{ owner_user_id: string | null }>(
      `SELECT owner_user_id FROM projects
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL AND status = 'active'
        LIMIT 1`,
      [target.projectId, identity.spaceId],
    );
    const owner = project.rows[0]?.owner_user_id ?? null;
    return owner !== null && owner === identity.userId;
  }
  const space = await db.query<{ type: string; created_by_user_id: string | null; role: string | null }>(
    `SELECT s.type, s.created_by_user_id, m.role
       FROM spaces s
       LEFT JOIN space_memberships m
         ON m.space_id = s.id AND m.user_id = $2 AND m.status = 'active'
      WHERE s.id = $1
      LIMIT 1`,
    [identity.spaceId, identity.userId],
  );
  const row = space.rows[0];
  if (!row) return false;
  if (row.type === "personal") return row.role === "owner";
  return row.created_by_user_id !== null && row.created_by_user_id === identity.userId;
}

/**
 * Whether this person configures an Agent, for a caller that has already read
 * its row: a managed Assistant by `canConfigureAssistant`, any other Agent by
 * `canChangeAgent`. `agent` must be the `agents` row read by this Space and
 * `agentId`, never request data: nothing here reads an Assistant's kind or
 * `project_id` again. `canConfigureAgentResources` reads the row itself.
 */
export async function canConfigureLoadedAgent(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
  agent: { agent_kind: string; project_id: string | null },
): Promise<boolean> {
  return agent.agent_kind === "system_assistant"
    ? canConfigureAssistant(db, identity, { projectId: agent.project_id })
    : canChangeAgent(db, identity, agentId);
}

/** Resource-only configuration of a managed Assistant follows its existing settings owner. */
export async function canConfigureAgentResources(db: Queryable, identity: SpaceUserIdentity, agentId: string): Promise<boolean> {
  const row = (await db.query<{ project_id: string | null; agent_kind: string }>(
    "SELECT project_id,agent_kind FROM agents WHERE id=$1 AND space_id=$2",
    [agentId, identity.spaceId],
  )).rows[0];
  return !!row && canConfigureLoadedAgent(db, identity, agentId, row);
}

/** The gate on identity, definition edits and version restore; refuses as "not found". */
export async function assertAgentOwner(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
): Promise<void> {
  if (!(await canChangeAgent(db, identity, agentId))) throw new HttpError(404, "Agent not found");
}

/** Whether this person can read the Agent at all — the floor for pointing work at it. */
export async function canReadAgent(
  db: Queryable,
  identity: SpaceUserIdentity,
  agentId: string,
): Promise<boolean> {
  return agentContentReadable(db, identity, agentId);
}
