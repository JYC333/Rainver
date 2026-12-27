import type { ServerConfig } from "../../config.js";
import { contentReadSql, projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { pluginRoleAgentRefusal } from "../plugins/agentRoleAdmission.js";
import { conversationAgentParticipatesSql, roomAgentUseSql, runExecutionPlacement } from "../access/roomExecutionAccess.js";
import { runExecutionPolicy } from "./executionPolicyRuntime.js";
import { gmailDigestRunContext } from "./gmailDigestContract.js";
import type { Queryable, RunRecord } from "./runRepositoryTypes.js";

export type RunExecutionCandidate = Pick<
  RunRecord, "space_id" | "instructed_by_user_id" | "project_id" | "project_folder_id" | "run_group_id"
> & Partial<Pick<RunRecord, "agent_id" | "session_id" | "id" | "contract_snapshot_json" | "owner_user_id" | "visibility">>;

export interface RunExecutionAuthorization {
  allowed: boolean;
  error_code?: string;
  error_message?: string;
}

export async function checkRunExecutionAuthorization(
  db: Queryable, config: ServerConfig | undefined, run: RunExecutionCandidate,
): Promise<RunExecutionAuthorization> {
  // A digest delivery starts only while its consent and its conversation's whole audience still admit it
  // (the same rule as the scheduler, every Gmail send and settlement); a refusal settles the delivery.
  if (gmailDigestRunContext(run)) {
    const admitted = run.id && run.instructed_by_user_id
      ? await runExecutionPolicy(config).admitGmailDigest(db, { spaceId: run.space_id, ownerUserId: run.instructed_by_user_id, runId: run.id })
      : { ok: false as const, code: "gmail_digest_unavailable" as const };
    if (!admitted.ok) {
      return { allowed: false, error_code: admitted.code, error_message: admitted.code === "gmail_digest_audience_not_owner"
        ? "Automatic application updates run only in the mailbox owner's own private conversation, so they were not run here."
        : admitted.code === "gmail_digest_audience_outside_project"
        ? "Someone who reads this conversation does not work in its Project, so this Gmail digest was not run."
        : admitted.code === "gmail_digest_rule_changed"
        ? "This automatic application update was started for an earlier version of its rule or model, so it was not run; its mail waits for the current one."
        : admitted.code === "gmail_digest_agent_not_in_project"
        ? "Its Agent is no longer on the Project's Agent list, so this Gmail automation was not run."
        : "This Gmail digest no longer has permission to run." };
    }
  }
  // A plugin's companion Agent runs only in a Project and Room where its plugin is set up now.
  const pluginAgent = await pluginRoleAgentRefusal(db, config, run);
  if (pluginAgent) return { allowed: false, ...pluginAgent };
  if (!run.instructed_by_user_id) return { allowed: true };
  // Where the Run executes: the one resolution claim, companion admission and
  // plugin entry use, so a Run with or without a Run Group is decided by the
  // same Room and conversation. Inside a Room the instructing person must be an
  // active member who reads that conversation (its frozen audience) and the
  // Agent usable there (`roomAgentUseSql`: an active Room Agent, through the
  // person's content read of it or a live Room grant). Reading the Agent
  // alone never admits it into a Room, and a Room grant never reads it.
  const placement = await runExecutionPlacement(db, run.space_id, run);
  const result = await db.query<{ allowed: boolean }>(
    `SELECT (
        EXISTS (
          SELECT 1
            FROM space_memberships membership
           WHERE membership.space_id = $1
             AND membership.user_id = $2
             AND membership.status = 'active'
        )
        AND (
          $3::varchar IS NULL
          OR ${projectReadAccessSql("$1", "$3", "$2")}
        )
        AND (
          $4::varchar IS NULL
          OR EXISTS (
            SELECT 1
              FROM room_user_members room_member
             WHERE room_member.room_id = $4
               AND room_member.space_id = $1
               AND room_member.user_id = $2
               AND room_member.status = 'active'
          )
        )
        AND ($7::varchar IS NULL OR ${roomConversationAudienceSql("$1", "$7", "$2")})
        AND (
          $5::varchar IS NULL
          OR EXISTS (
            SELECT 1
              FROM project_folders execution_folder
             WHERE execution_folder.id = $5
               AND execution_folder.space_id = $1
               AND execution_folder.project_id = $3
               AND execution_folder.status = 'active'
          )
        )
        AND ($6::varchar IS NULL OR $7::varchar IS NULL OR ${conversationAgentParticipatesSql("$1", "$7", "$6")})
        AND ($6::varchar IS NULL OR EXISTS (
          SELECT 1 FROM agents execution_agent
           WHERE execution_agent.id = $6 AND execution_agent.space_id = $1
             AND execution_agent.status = 'active'
             AND (($4::varchar IS NULL AND ${contentReadSql("agent", "execution_agent", "$2")})
               OR ($4::varchar IS NOT NULL AND ${roomAgentUseSql("execution_agent", "$2", "$4")}))
        ))
      ) AS allowed`,
    [
      run.space_id,
      run.instructed_by_user_id,
      run.project_id,
      placement.room_id,
      run.project_folder_id,
      run.agent_id ?? null,
      placement.session_id,
    ],
  );
  return result.rows[0]?.allowed
    ? { allowed: true }
    : {
        allowed: false,
        error_code: "run_execution_authorization_revoked",
        error_message: "Run execution authorization is no longer active.",
      };
}
