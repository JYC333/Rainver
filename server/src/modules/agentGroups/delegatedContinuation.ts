import { LARGE_CONTEXT_TOKENS } from "./handoffBudget.js";
import { workspaceContributorsReadableSql } from "../projectFolders/workspaceContributors.js";
import { visibleMessagePathSql } from "../sessions/messagePath.js";
import { createHash } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { delegatedFramingSummary } from "../runs/contextTaint.js";
import { HARD_TERMINAL_RUN_STATUSES } from "../runs/orchestrationResults.js";
import { endedBeforePromptSql, lastLaunchInterruptedSql } from "../runs/runInterruption.js";
import { BROWSER_PAGE_READ } from "@rainver/protocol";

/** A Run that ended unfinished because a subscription limit or a server restart interrupted its last launch. */
const interruptedRun = (alias: string): string =>
  `(${alias}.status IN ('cancelled', 'failed', 'orphaned') AND ${lastLaunchInterruptedSql(alias)})`;

// A Room child is selected_users even when its only private input is its
// own framing. Require the complete current proof. The one plugin read allowed
// beside it is a browser page read under the instructing person: every new Run
// of the conversation inherits those reads anyway, so a fresh session is held
// to the same limits. Missing, malformed and future summaries all fail closed.
function safeContext(alias: "previous" | "history"): string {
  return `(${alias}.has_context_taint = false AND ${alias}.context_taint_json IS NULL
    OR (${alias}.visibility = 'selected_users' AND ${alias}.owner_user_id = $7
      AND ${alias}.instructed_by_user_id = $7
      AND ${alias}.has_context_taint AND ${alias}.context_taint_json - 'plugin_reads' = $20::jsonb
      AND (NOT (${alias}.context_taint_json ? 'plugin_reads')
        OR ${alias}.context_taint_json->'plugin_reads' = jsonb_build_array($22::jsonb)))) IS TRUE`;
}

/**
 * The Run was delegated by the current coordinator Run ($3), or by an earlier, ended turn of the same coordinator:
 * the same Agent version for the same person and Project, whose message is still on the conversation's visible path.
 */
function sameCoordinator(alias: "previous" | "history"): string {
  return `(${alias}.parent_run_id = $3 OR EXISTS (
    SELECT 1 FROM runs earlier JOIN runs now_run ON now_run.id = $3 AND now_run.space_id = $2
      JOIN messages asked ON asked.space_id = earlier.space_id AND asked.session_id = earlier.session_id
        AND asked.id = earlier.model_override_json#>>'{chat_turn,user_message_id}'
     WHERE earlier.id = ${alias}.parent_run_id AND earlier.space_id = $2 AND earlier.session_id = $4
       AND now_run.session_id = $4 AND earlier.agent_id = now_run.agent_id
       AND earlier.agent_version_id = now_run.agent_version_id
       AND earlier.project_id IS NOT DISTINCT FROM now_run.project_id
       AND earlier.instructed_by_user_id = $7 AND now_run.instructed_by_user_id = $7
       AND earlier.created_at < now_run.created_at
       AND earlier.status IN (${HARD_TERMINAL_RUN_STATUSES.map((status) => `'${status}'`).join(", ")})
       AND ${visibleMessagePathSql({ alias: "asked", spaceParam: "$2", sessionParam: "$4" })}))`;
}

/** No later Run did any work in the session: one that ended before its prompt left it as it was. */
const latestInSession = `NOT EXISTS (
  SELECT 1 FROM runs later WHERE later.space_id = previous.space_id AND later.host_task_thread_id = thread.id
    AND later.id <> previous.id AND later.created_at >= previous.created_at AND NOT ${endedBeforePromptSql("later")})`;

export function delegationAudienceDigest(userIds: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify([...new Set(userIds)].sort())).digest("hex");
}

/** Why a verified source's session is not resumed; its saved commit and report still are. */
type SessionRefusal = "aged_cache" | "context_too_large" | "used_by_later_run" | "session_unavailable";

interface Continuation {
  run_id: string;
  thread_id: string | null;
  refusal: SessionRefusal | null;
  old_commit: string;
  workspace_id: string;
  generation: number;
  aged_cache: boolean;
  /** The source was interrupted and never resumed, so its work is unfinished. */
  interrupted: boolean;
}

/**
 * Check an earlier delegation's saved basis, then lock any reusable session.
 * It was delegated by this coordinator Run or by an earlier turn of the same
 * coordinator in the same workspace (`sameCoordinator`), and so was every other
 * Run its session holds. It has completed, or a usage limit or server restart interrupted it and it ended
 * without another launch: that one is held to every same check except that its
 * session need not be known to hold the Agent's standing identity, which the
 * caller sends again. An
 * interrupted session is resumed however old its cache is: its unfinished work
 * exists nowhere else, and reading it all again costs more than the context.
 */
type ContinuationInput = {
    spaceId: string;
    parentRunId: string;
    sessionId: string;
    agentId: string;
    agentVersionId: string;
    userId: string;
    profileId: string;
    hostId: string;
    locationId: string;
    runtimeKey: string;
    installation: string;
    config: unknown;
    granteeIds: readonly string[];
    audienceDigest: string;
    identityDigest: string;
  } & ({ access: "read" } | {
    access: "write";
    modelName: string | null;
    runtimeConfig: Record<string, unknown>;
    runtimePolicy: Record<string, unknown>;
    contextPolicy: Record<string, unknown>;
  });

async function lockDelegatedContinuation(
  db: Queryable, input: ContinuationInput & { previousRunId: string },
): Promise<Continuation | null> {
  const { runtime_installation: _installation, ...runtimeConfig } = input.access === "write" ? input.runtimeConfig : {};
  const profile = input.access === "write" ? [input.modelName, runtimeConfig, input.runtimePolicy] : null;
  const result = await db.query<Continuation>(`
    SELECT previous.id AS run_id,
           CASE WHEN NOT (${latestInSession}) THEN 'used_by_later_run'
                WHEN thread.context_tokens > thread.context_window_tokens / 4 THEN 'context_too_large'
                ELSE 'session_unavailable' END AS refusal,
           CASE WHEN thread.status = 'active'
                AND ${latestInSession} AND thread.dispatch_lock_id IS NULL
                AND thread.vendor_session_id IS NOT NULL
                AND NOT (thread.retired_vendor_session_ids ? thread.vendor_session_id)
                AND CASE WHEN previous.status = 'succeeded' THEN
                  thread.identity_digest = $16 AND thread.identity_digest_run_id IS NOT NULL
                  AND (thread.identity_digest_run_id = previous.id OR
                    (previous.model_override_json#>>'{host_thread,identity_sent}' = 'false'
                     AND previous.model_override_json#>>'{host_thread,identity_digest}' = $16
                     AND previous.model_override_json#>>'{host_thread,runtime_session_id}' = thread.vendor_session_id))
                  ELSE previous.model_override_json#>>'{host_thread,runtime_session_id}' = thread.vendor_session_id END
                AND thread.pending_archive_at IS NULL AND thread.handoff_artifact_id IS NULL
                AND thread.context_tokens BETWEEN 1 AND thread.context_window_tokens / 4
                THEN thread.id END AS thread_id,
           previous.status <> 'succeeded' AS interrupted,
           CASE WHEN previous.status='succeeded' AND thread.runtime_key='claude_code' AND thread.context_tokens >= $21
                AND ${latestInSession} AND thread.vendor_session_id IS NOT NULL
             THEN EXISTS (
               SELECT 1 FROM token_usage_events u
                WHERE u.space_id=previous.space_id AND u.run_id=previous.id AND u.runtime_key=thread.runtime_key
                  AND u.source_type='local_run' AND u.execution_channel='local_cli' AND u.usage_accuracy='provider_reported'
                  AND u.external_session_id=thread.vendor_session_id AND u.dimensions_json->>'run_outcome'='succeeded'
                  AND previous.ended_at <= now() - CASE u.metadata_json#>>'{cli_usage,cache_ttl_seconds}'
                    WHEN '3600' THEN interval '54 minutes' WHEN '300' THEN interval '5 minutes' END
             ) ELSE false END AS aged_cache,
           COALESCE(review.expected_commit, saved.checkpoint_commit) AS old_commit,
           workspace.id AS workspace_id, workspace.generation
      FROM runs previous
      JOIN run_delegations delegation ON delegation.id = previous.delegation_id AND delegation.space_id = previous.space_id
      JOIN host_threads thread ON thread.id = previous.host_task_thread_id AND thread.space_id = previous.space_id
      JOIN execution_workspace_runs parent ON parent.run_id = previous.parent_run_id AND parent.space_id = previous.space_id
        AND parent.access_mode = 'write'
      JOIN execution_workspaces workspace ON workspace.id = parent.workspace_id AND workspace.space_id = parent.space_id
        AND workspace.owner_kind = 'conversation' AND workspace.session_id = $4
        AND workspace.workspace_location_id = $10 AND workspace.execution_host_id = $9
      JOIN execution_workspace_runs current ON current.run_id = $3 AND current.space_id = previous.space_id
        AND current.access_mode = 'write' AND current.workspace_id = workspace.id
      LEFT JOIN execution_workspace_reviews review ON $17 = 'read' AND review.run_id = previous.id
        AND review.space_id = previous.space_id AND review.workspace_id = workspace.id
      LEFT JOIN execution_workspace_runs saved ON $17 = 'write' AND saved.run_id = previous.id
        AND saved.space_id = previous.space_id AND saved.workspace_id = workspace.id
        AND saved.change_set_id = parent.change_set_id AND saved.access_mode = 'write'
      LEFT JOIN workspace_change_sets batch ON batch.id = saved.change_set_id AND batch.space_id = saved.space_id
     WHERE previous.id = $1 AND previous.space_id = $2 AND ${sameCoordinator("previous")} AND previous.session_id = $4
       AND previous.agent_id = $5 AND previous.agent_version_id = $6 AND previous.instructed_by_user_id = $7
       AND previous.runtime_profile_id = $8 AND previous.model_provider_id IS NULL
       AND (previous.status = 'succeeded' OR ${interruptedRun("previous")}) AND previous.delegation_id IS NOT NULL AND ${safeContext("previous")}
       AND previous.contract_snapshot_json->>'workspace_access' = $17
       AND previous.model_override_json->(CASE WHEN $17 = 'read' THEN 'delegated_review' ELSE 'delegated_write' END)->>'audience_digest' = $15
       AND COALESCE(previous.model_override_json->'workspace_access', '[]'::jsonb) = '[]'::jsonb
       AND COALESCE(previous.model_override_json->'acp_session_config', '[]'::jsonb) = $13::jsonb
       AND workspace.state = 'ready'
       AND (($17 = 'read' AND review.state = 'verified' AND review.observed_commit = review.expected_commit
             AND workspace.generation = review.generation AND review.workspace_location_id = $10)
         OR ($17 = 'write' AND saved.checkpoint_state = 'saved' AND saved.checkpoint_commit IS NOT NULL
             AND parent.checkpoint_state = 'saved' AND saved.change_set_id = current.change_set_id AND batch.state = 'open' AND batch.generation = workspace.generation
             AND COALESCE(delegation.context_policy_json, '{}'::jsonb) = $19::jsonb
             AND previous.runtime_profile_snapshot_json->>'backend_mode' = 'runtime_native'
             AND previous.runtime_profile_snapshot_json->>'runtime_installation' = $12
             AND jsonb_build_array(previous.runtime_profile_snapshot_json->'model_name',
                   (previous.runtime_profile_snapshot_json->'runtime_config_json') - 'runtime_installation',
                   previous.runtime_profile_snapshot_json->'runtime_policy_json') = $18::jsonb))
       AND thread.agent_id = $5 AND thread.session_id = $4 AND thread.last_session_id = $4
       AND thread.execution_host_id = $9 AND thread.workspace_mode = 'location'
       AND thread.workspace_location_id = $10
       AND thread.runtime_key = $11 AND thread.runtime_installation = $12
       AND thread.container_kind = 'conversation' AND thread.delegation_id IS NOT NULL
       AND thread.execution_workspace_json->>'id' = workspace.id
       AND thread.execution_workspace_json->>'generation' = workspace.generation::text
       AND ARRAY(SELECT DISTINCT grant_row.grantee_user_id::text FROM content_access_grants grant_row
                  WHERE grant_row.space_id = previous.space_id AND grant_row.resource_type = 'run'
                    AND grant_row.resource_id = previous.id AND grant_row.revoked_at IS NULL
                    AND grant_row.access_level = 'full' ORDER BY 1)
           = ARRAY(SELECT DISTINCT user_id FROM unnest($14::text[]) AS ids(user_id) ORDER BY 1)
       AND NOT EXISTS (
         SELECT 1 FROM runs history WHERE history.host_task_thread_id = thread.id AND history.space_id = previous.space_id
           AND history.id <> previous.id AND (history.started_at IS NOT NULL OR history.has_context_taint)
           AND (NOT (${safeContext("history")}) OR NOT ${sameCoordinator("history")} OR
             ARRAY(SELECT DISTINCT history_grant.grantee_user_id::text FROM content_access_grants history_grant
                     WHERE history_grant.space_id = history.space_id AND history_grant.resource_type = 'run'
                       AND history_grant.resource_id = history.id AND history_grant.revoked_at IS NULL
                       AND history_grant.access_level = 'full' ORDER BY 1)
               <> ARRAY(SELECT DISTINCT user_id FROM unnest($14::text[]) AS ids(user_id) ORDER BY 1)))
     FOR UPDATE OF thread`, [
    input.previousRunId, input.spaceId, input.parentRunId, input.sessionId, input.agentId, input.agentVersionId,
    input.userId, input.profileId, input.hostId, input.locationId, input.runtimeKey, input.installation,
    JSON.stringify(input.config), input.granteeIds, input.audienceDigest, input.identityDigest,
    input.access, JSON.stringify(profile), JSON.stringify(input.access === "write" ? input.contextPolicy : {}), JSON.stringify(delegatedFramingSummary(input.userId)),
    LARGE_CONTEXT_TOKENS,
    JSON.stringify({ plugin_id: BROWSER_PAGE_READ, data_class: "sensitive", owner_user_id: input.userId }),
  ]);
  const candidate = result.rows[0];
  // Decide on the next authorized delegation. Rainver closes the ACP process
  // at settlement, so there is no idle session to compact in the background.
  if (candidate?.aged_cache) candidate.thread_id = null;
  if (candidate) candidate.refusal = candidate.thread_id ? null : candidate.aged_cache ? "aged_cache" : candidate.refusal;
  return candidate && (input.access === "write" || candidate.thread_id) ? candidate : null;
}

/**
 * The Runs a named one can be continued from, best first: the last Run that worked in its session, which holds the
 * named one's work and everything after it, then the named Run itself. A follow-up that failed before its prompt is
 * passed over, also when it is the one named. A session is the named Run's only if that Run aimed at it or used it.
 */
async function continuationCandidates(
  db: Queryable, input: { spaceId: string; sessionId: string; agentId: string; namedRunId: string },
): Promise<string[]> {
  const latest = (await db.query<{ id: string }>(
    `SELECT latest.id FROM runs named
       JOIN host_threads thread ON thread.id = named.host_task_thread_id AND thread.space_id = named.space_id
         AND thread.container_kind = 'conversation' AND thread.delegation_id IS NOT NULL
       JOIN runs latest ON latest.space_id = named.space_id AND latest.host_task_thread_id = thread.id
         AND latest.session_id = named.session_id AND latest.agent_id = named.agent_id AND latest.delegation_id IS NOT NULL
      WHERE named.id = $1 AND named.space_id = $2 AND named.session_id = $3 AND named.agent_id = $4
        AND (named.model_override_json#>>'{host_thread,runtime_session_id}' = thread.vendor_session_id
          OR EXISTS (SELECT 1 FROM token_usage_events used WHERE used.space_id = named.space_id
                      AND used.run_id = named.id AND used.external_session_id = thread.vendor_session_id))
        AND NOT ${endedBeforePromptSql("latest")}
      ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1`,
    [input.namedRunId, input.spaceId, input.sessionId, input.agentId],
  )).rows[0];
  return [...new Set([...(latest ? [latest.id] : []), input.namedRunId])];
}

/**
 * What a follow-up continues: the Run it names, or for a writer without one the last completed Run of the same Task.
 * The session is resumed when one candidate allows it; otherwise a writer still gets the named Run's saved commit.
 */
export async function resolveDelegatedContinuation(
  db: Queryable, input: ContinuationInput & { requested?: string; task?: string },
): Promise<Continuation | null> {
  const { requested, task, ...source } = input;
  const writer = {
    space: input.spaceId, session: input.sessionId, parent: input.parentRunId, writer: input.agentId, user: input.userId,
  };
  const named = requested ?? (input.access === "write" && task ? await resolveWriterSource(db, { ...writer, task }) : null);
  if (!named) return null;
  let found: Continuation | null = null;
  for (const id of await continuationCandidates(db, { ...input, namedRunId: named })) {
    if (input.access === "write" && !await resolveWriterSource(db, { ...writer, requested: id })) continue;
    const candidate = await lockDelegatedContinuation(db, { ...source, previousRunId: id });
    if (candidate?.thread_id) return candidate;
    found = candidate ?? found;
  }
  return found;
}

/** Follow a specific writer or the last writer for an admitted collaboration.
 * A later coordinator Run must own the same open workspace batch (ADR 0029).
 * An interrupted writer is a source only when named.
 * Never infer a task from text, time proximity or the last Agent in a Room. */
async function resolveWriterSource(db: Queryable, input: {
  space: string; session: string; parent: string; writer: string; user: string;
  requested?: string; task?: string;
}): Promise<string | null> {
  const source = (await db.query<{ id: string }>(
    `SELECT child.id
       FROM runs current_parent
       JOIN runs child ON child.space_id=current_parent.space_id AND child.session_id=current_parent.session_id
       JOIN run_delegations d ON d.space_id=child.space_id AND d.id=child.delegation_id
         AND d.requesting_agent_id=current_parent.agent_id AND d.parent_run_id=child.parent_run_id
       JOIN runs prior_parent ON prior_parent.space_id=child.space_id AND prior_parent.id=child.parent_run_id
         AND prior_parent.session_id=current_parent.session_id AND prior_parent.agent_id=current_parent.agent_id
         AND prior_parent.agent_version_id=current_parent.agent_version_id AND prior_parent.project_id=current_parent.project_id
       JOIN execution_workspace_runs owner_binding ON owner_binding.run_id=current_parent.id
         AND owner_binding.space_id=current_parent.space_id AND owner_binding.access_mode='write'
         AND owner_binding.checkpoint_state='saved'
       JOIN execution_workspace_runs saved ON saved.space_id=child.space_id AND saved.run_id=child.id
         AND saved.workspace_id=owner_binding.workspace_id AND saved.change_set_id=owner_binding.change_set_id
         AND saved.access_mode='write' AND saved.checkpoint_state='saved'
       JOIN workspace_change_sets batch ON batch.id=saved.change_set_id AND batch.space_id=child.space_id AND batch.state='open'
      WHERE current_parent.id=$1 AND current_parent.space_id=$2 AND current_parent.session_id=$3
        AND child.agent_id=$4 AND current_parent.instructed_by_user_id=$5 AND prior_parent.instructed_by_user_id=$5
        AND child.instructed_by_user_id=$5
        AND (child.status='succeeded' OR ($6::text IS NOT NULL AND ${interruptedRun("child")}))
        AND ($6::text IS NULL OR child.id=$6)
        AND ($7::text IS NULL OR (d.budget_json->>'collaboration_task_id'=$7
          AND child.model_override_json#>>'{delegated_write,task_id}'=$7))
        AND ${workspaceContributorsReadableSql("batch", "$5")}
        AND (prior_parent.id=current_parent.id OR (
          prior_parent.status IN (${HARD_TERMINAL_RUN_STATUSES.map((status) => `'${status}'`).join(", ")})
          AND prior_parent.created_at<current_parent.created_at
          AND EXISTS (SELECT 1 FROM messages trigger_message WHERE trigger_message.session_id=$3
            AND trigger_message.space_id=$2 AND trigger_message.id=prior_parent.model_override_json#>>'{chat_turn,user_message_id}'
            AND ${visibleMessagePathSql({alias:"trigger_message",spaceParam:"$2",sessionParam:"$3"})})))
      ORDER BY child.ended_at DESC NULLS LAST,child.id DESC LIMIT 1`,
    [input.parent, input.space, input.session, input.writer, input.user, input.requested ?? null, input.task ?? null],
  )).rows[0];
  return source?.id ?? null;
}
