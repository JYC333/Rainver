import { STOPPED_MERGE_STATUSES } from "../hosts/taskMergeStatuses.js";
import { createHash, randomUUID } from "node:crypto";
import type { AgentAttentionQuery, AgentAttentionPage, AgentAttentionRevision, AgentAttentionReadRequest, AgentWorkItem, WorkspaceIntegrationNotice } from "@rainver/protocol";
import { ATTENTION_RETENTION_HOURS, workPromptsUnread, RUN_STATUS_VALUES, RUN_TERMINAL_STATUS_VALUES } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { HttpError } from "../routeUtils/common.js";
import { contentReadSql, contentAccessLevelSql, runReadSql, runRowReadSql, projectReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { responsibleUserSql, responsibleAgentSql } from "../projectWork/index.js";
import { visibleRoomTranscriptAgainstHeadSql, messageStartedRunSql, openHumanQuestionSql, attentionSessionReadSql, replyRevisionSql } from "../sessions/index.js";
import { conversationIntegrationSummaries, integrationSessionKey, type ConversationIntegrationSummary } from "../projectFolders/workspaceIntegrationSummary.js";
import { firstWorkPage } from "./readModel.js";
import { currentRunRules, type CurrentRunFacts } from "./semantics.js";
import { subjectId } from "./subjectIdentity.js";
export interface WorkTarget {
  space_id: string;
  identity: AgentWorkItem["identity"];
}
export interface RunFact extends CurrentRunFacts {
  /** Database-owned status change counter (`runs.status_version`). */
  status_version?: number;
  reading_background?: boolean;
  /**
   * Its conversation's transcript shows this Run's reply, or its turn when it
   * ended without one: opening the conversation is what reads it.
   */
  in_transcript?: boolean;
  workspace_merge_run?: boolean;
  workspace_merge_outcome?: Exclude<WorkspaceIntegrationNotice["outcome"], "repair_started"> | null;
  agent_name?: string | null;
  runtime_key?: string | null;
  automation_id: string | null;
  workflow_execution_id: string | null;
  autonomy_tick_id: string | null;
  autonomy_candidate_id: string | null;
  contract_source: AgentWorkItem["runs"][number]["contract_source"];
  agent_id: string | null;
  status: AgentWorkItem["runs"][number]["status"];
  owner_user_id: string | null;
  instructed_by_user_id: string | null;
  project_id: string | null;
  project_name?: string | null;
  room_id: string | null;
  group_title: string | null;
  session_readable: boolean;
  session_title: string | null;
  access_level: "full" | "summary";
  created_at: string;
  ended_at: string | null;
  started_at: string | null;
  attempt_id: string | null;
  result_at: string | null;
  retry_of_run_id: string | null;
  run_role: "execution" | "coordinator";
  task_run_role: string | null;
  task_role: AgentWorkItem["runs"][number]["task_role"];
  plan_id: string | null;
  plan_node_id: string | null;
  authorization_request_id: string | null;
  authorization_pending: boolean;
  supervisor_review: boolean;
  message_id: string | null;
  message_revision: string | null;
  message_at: string | null;
  question_open: boolean;
  question_user_id: string | null;
  wait_quota: boolean;
  wait_turn: boolean;
  wait_scope: string | null;
  dependency_run_ids: string[];
  chat_completed: "succeeded" | "failed" | null;
  is_chat_turn: boolean;
  pending_delegations: boolean;
  superseded_by_delegation_continuation: boolean;
  /** Digest of the row as the database returned it; see `previousRuns` of `facts`. */
  fact_version?: string;
}
/** A Run's dependencies before the ones the viewer may not read are left out. */
const declaredDependencies = new WeakMap<RunFact, readonly string[]>();
/** A conversation the viewer reads in which an Agent Run they may not read is unfinished. Carries nothing of the Run. */
export interface ActiveSession {
  space_id: string;
  session_id: string;
}
const UNFINISHED_STATUSES = RUN_STATUS_VALUES.filter(status => !(RUN_TERMINAL_STATUS_VALUES as readonly string[]).includes(status));
export interface TaskFact {
  id: string;
  space_id: string;
  project_id: string | null;
  project_name?: string | null;
  title: string;
  status: AgentWorkItem["task_status"];
  completed_at: string | null;
  updated_at: string;
  source_run_id: string | null;
  responsible_user_id: string | null;
  responsible_agent_id: string | null;
  access_level: "full" | "summary";
}
export interface ExtraSubject {
  run_id: string | null;
  task_id: string | null;
  space_id: string;
  subject: AgentAttentionRevision;
  reason: AgentWorkItem["reasons"][number];
  at: string;
  expires_at?: string | null;
}
export interface StoredRead {
  space_id: string;
  work_kind: string;
  work_source_id: string;
  read_subject_kind: string;
  read_subject_id: string;
  last_read_revision_json: AgentAttentionRevision | null;
  read_at: string | null;
  manual_unread: boolean;
  state_version: number;
  /** When this reading decision was last made; a later reply of the user's own outranks a manual unread. */
  updated_at: string;
}
/** The viewer's own latest message in a Session: replying is reading everything before it. */
export interface OwnActivity {
  space_id: string;
  session_id: string;
  at: string;
}
const level = (kind: string, alias: string) => contentAccessLevelSql({
  definition: contentResourceDefinition(kind)!,
  alias,
  userExpr: "$1"
});

// The persisted facts `currentRunRules` reads, selected the same way for the
// Runs a viewer reads and for the ones they do not. `r` is the Run row (after
// BACKGROUND_FIELDS for ROUTINE_BACKGROUND_SQL), `fields.contract` its contract.
const BACKGROUND_FIELDS = `COALESCE(
        -- Tidying a Project's documents: after a turn captured something, or asked for by hand.
        fields.contract #>> '{policy_context_json,managed_execution}'='project_work_docs'
        -- A question about a PDF is answered where it was asked.
        OR fields.contract #>> '{policy_context_json,managed_execution}'='reader_question'
        OR r.trigger_origin IN ('system','job') AND (
          fields.contract #>> '{workflow_input_json,gmail_digest,delivery_id}' IS NOT NULL
          OR fields.contract #>> '{policy_context_json,managed_execution}'='gmail_digest'
          OR fields.contract #>> '{workflow_input_json,phd_search,revision}' IS NOT NULL
          OR (fields.contract #>> '{policy_context_json,managed_execution}'='source_annotation'
            AND fields.contract #>> '{source,id}'='source_annotation:' || r.space_id)
        ),false) AS domain_background,
        COALESCE(r.trigger_origin IN ('system','job') AND (
          fields.contract->'workflow_input_json'->'source_goal'->>'purpose'='collect'
          OR fields.contract->'workflow_input_json'->'information_briefing'->>'scope_key' LIKE 'following:%'
        ),false) AS reading_background`;
const ROUTINE_BACKGROUND_SQL = `(r.reading_background OR r.domain_background OR r.trigger_origin='autonomous' OR
        (r.trigger_origin='automation' AND COALESCE(origin.trigger_type,workflow_origin.trigger_type) IS DISTINCT FROM 'manual'))
        AND NOT r.is_workspace_merge`;
const RETRY_SUPERSEDED_SQL = `EXISTS (SELECT 1 FROM messages superseded WHERE superseded.space_id=r.space_id AND superseded.run_id=r.id AND superseded.role='assistant' AND superseded.metadata_json->>'retry_superseded'='true')`;
const ORIGIN_JOINS = `LEFT JOIN LATERAL (
      SELECT ar.automation_id,ar.workflow_execution_id,ar.trigger_type FROM automation_runs ar
      JOIN automations auto ON auto.id=ar.automation_id AND auto.space_id=r.space_id
      WHERE ar.run_id=r.id ORDER BY ar.created_at DESC,ar.id LIMIT 1
    ) origin ON true
    LEFT JOIN LATERAL (
      SELECT linked.id,linked.automation_id,linked.trigger_type FROM (
        SELECT execution.id,execution.automation_id,execution.trigger_type
        FROM workflow_executions execution
        WHERE execution.space_id=r.space_id AND execution.root_run_id=r.id
        UNION ALL
        SELECT execution.id,execution.automation_id,execution.trigger_type
        FROM workflow_execution_node_runs node_run
        JOIN workflow_execution_nodes node ON node.id=node_run.node_id AND node.space_id=node_run.space_id
        JOIN workflow_executions execution ON execution.id=node.execution_id AND execution.space_id=node.space_id
        WHERE node_run.run_id=r.id AND node_run.space_id=r.space_id
      ) linked ORDER BY linked.id LIMIT 1
    ) workflow_origin ON true`;
const TASK_LINK_JOINS = `LEFT JOIN LATERAL (SELECT array_agg(DISTINCT tr.task_id) AS task_ids,min(tr.role) AS role
      FROM task_runs tr WHERE tr.run_id=r.id AND tr.space_id=r.space_id) links ON true
    LEFT JOIN LATERAL (
      SELECT linked.source_task_id,linked.plan_id,linked.plan_node_id FROM (
        SELECT p.source_task_id,p.id AS plan_id,pnr.plan_node_id,0 AS priority
        FROM plan_node_runs pnr JOIN plan_nodes pn ON pn.id=pnr.plan_node_id AND pn.space_id=pnr.space_id
        JOIN plan_versions pv ON pv.id=pn.plan_version_id AND pv.space_id=pn.space_id
        JOIN plans p ON p.id=pv.plan_id AND p.space_id=pv.space_id
        WHERE pnr.run_id=r.id AND pnr.space_id=r.space_id
        UNION ALL
        SELECT p.source_task_id,p.id,NULL::varchar,1 FROM plans p
        WHERE p.root_run_id=r.id AND p.space_id=r.space_id
      ) linked ORDER BY linked.priority,linked.plan_id,linked.plan_node_id LIMIT 1
    ) plan_link ON true`;

/** Batched source queries and one neighbor query per frontier; no trace/event bodies. */
export class AgentAttentionRepository {
  constructor(readonly db: Queryable) {}
  async baseline(userId: string): Promise<string> {
    const existing = await this.db.query<{ enabled_at: string }>(
      `SELECT enabled_at::text FROM agent_attention_baselines WHERE user_id=$1`, [userId]);
    if (existing.rows[0]) return new Date(existing.rows[0].enabled_at).toISOString();
    await this.db.query(`INSERT INTO agent_attention_baselines(user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
    const result = await this.db.query<{
      enabled_at: string;
    }>(`SELECT enabled_at::text FROM agent_attention_baselines WHERE user_id=$1`, [userId]);
    return new Date(result.rows[0]!.enabled_at).toISOString();
  }

  /**
   * The baseline as it stands, for reads that must not enable anything: an
   * existing one is used unchanged; without one, this statement's time stands
   * in, as if enabled now, the moment an enabling read would record. Nothing is written.
   */
  async currentBaseline(userId: string): Promise<string> {
    const result = await this.db.query<{ enabled_at: string }>(
      `SELECT COALESCE((SELECT enabled_at FROM agent_attention_baselines WHERE user_id=$1), now())::text AS enabled_at`, [userId]);
    return new Date(result.rows[0]!.enabled_at).toISOString();
  }

  /** Only the authorized connected spectrum for item/PATCH; no user-wide facts. */
  async targetRunIds(userId: string, target: WorkTarget): Promise<string[]> {
    type Neighbor = {
      id: string;
      session_id: string | null;
      run_group_id: string | null;
      parent_run_id: string | null;
      root_run_id: string | null;
      cause_run_id: string | null;
      trigger_origin: string;
      model_override_json: { chat_turn?: { retry_of_run_id?: string } } | null;
    };
    const seedSql = target.identity.kind === "run" ? "SELECT id FROM runs WHERE space_id=$2 AND id=$3"
      : target.identity.kind === "agent_group" ? "SELECT id FROM runs WHERE space_id=$2 AND run_group_id=$3"
      : target.identity.kind === "session" ? `
        SELECT id FROM runs WHERE space_id=$2 AND session_id=$3
        UNION SELECT member.id FROM agent_run_groups g JOIN runs member
          ON member.run_group_id=g.id AND member.space_id=g.space_id
          WHERE g.space_id=$2 AND g.session_id=$3`
      : `
        SELECT run_id AS id FROM task_runs WHERE space_id=$2 AND task_id=$3
        UNION SELECT root_run_id FROM plans WHERE space_id=$2 AND source_task_id=$3
        UNION SELECT nr.run_id FROM plans p JOIN plan_versions v ON v.plan_id=p.id AND v.space_id=p.space_id
          JOIN plan_nodes n ON n.plan_version_id=v.id AND n.space_id=v.space_id
          JOIN plan_node_runs nr ON nr.plan_node_id=n.id AND nr.space_id=n.space_id
          WHERE p.space_id=$2 AND p.source_task_id=$3`;
    const seed = await this.db.query<Neighbor>(`SELECT r.id,r.session_id,r.run_group_id,
      r.parent_run_id,r.root_run_id,r.cause_run_id,r.trigger_origin,
      jsonb_build_object('chat_turn',jsonb_build_object('retry_of_run_id',
        r.model_override_json->'chat_turn'->>'retry_of_run_id')) AS model_override_json
      FROM (${seedSql}) candidate CROSS JOIN LATERAL (
        SELECT * FROM runs WHERE space_id=$2 AND id=candidate.id OFFSET 0
      ) r WHERE ${runReadSql("$1")}`,
      [userId, target.space_id, target.identity.source_id]);
    const visited = new Set<string>();
    const sessions = new Set<string>();
    const groups = new Set<string>();
    let frontier = seed.rows;
    while (frontier.length) {
      const ids: string[] = [], ancestors: string[] = [], sessionIds: string[] = [], groupIds: string[] = [];
      for (const run of frontier) {
        if (visited.has(run.id)) continue;
        visited.add(run.id);
        ids.push(run.id);
        for (const id of [run.parent_run_id, run.root_run_id,
          run.trigger_origin === "continuation" ? run.cause_run_id : null,
          run.model_override_json?.chat_turn?.retry_of_run_id]) {
          if (id && !visited.has(id)) ancestors.push(id);
        }
        if (run.session_id && !sessions.has(run.session_id)) {
          sessions.add(run.session_id);
          sessionIds.push(run.session_id);
        }
        if (run.run_group_id && !groups.has(run.run_group_id)) {
          groups.add(run.run_group_id);
          groupIds.push(run.run_group_id);
        }
      }
      if (!ids.length) break;
      // Each Session/group key is expanded once per traversal. OFFSET 0 keeps the
      // key lookup below the batch join: large arrays must not become Space scans.
      const neighbors = await this.db.query<Neighbor>(`WITH candidates AS MATERIALIZED (
        SELECT neighbor.id FROM unnest($3::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND id=key.id OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($4::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND parent_run_id=key.id OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($4::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND root_run_id=key.id OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($4::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND cause_run_id=key.id AND trigger_origin='continuation' OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($4::text[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND model_override_json->'chat_turn'->>'retry_of_run_id'=key.id OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($5::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND session_id=key.id OFFSET 0
        ) neighbor
        UNION SELECT neighbor.id FROM unnest($6::varchar[]) key(id) CROSS JOIN LATERAL (
          SELECT id FROM runs WHERE space_id=$2 AND run_group_id=key.id OFFSET 0
        ) neighbor
      ) SELECT r.id,r.session_id,r.run_group_id,r.parent_run_id,r.root_run_id,r.cause_run_id,r.trigger_origin,
        jsonb_build_object('chat_turn',jsonb_build_object('retry_of_run_id',r.model_override_json->'chat_turn'->>'retry_of_run_id')) AS model_override_json FROM candidates c CROSS JOIN LATERAL (
          SELECT * FROM runs WHERE space_id=$2 AND id=c.id OFFSET 0
        ) r WHERE ${runReadSql("$1")} ORDER BY r.id`,
        [userId, target.space_id, [...new Set(ancestors)], ids, sessionIds, groupIds]);
      frontier = neighbors.rows.filter(run => !visited.has(run.id));
    }
    return [...visited];
  }
  async readStatesForRuns(userId: string, target: WorkTarget | undefined, runs: readonly Pick<RunFact, "id" | "message_id" | "workspace_merge_outcome">[]): Promise<StoredRead[]> {
    // A Session-targeted view may resolve to a Task-owned work. Include the
    // authorized messages' decisions and any read of the former merge Run result.
    const messageIds = target ? runs.flatMap(run => run.message_id ? [run.message_id] : []) : [];
    const mergeNoticeRunIds = target ? runs.flatMap(run => run.workspace_merge_outcome ? [run.id] : []) : [];
    const reads = await this.db.query<StoredRead>(`SELECT space_id,work_kind,work_source_id,read_subject_kind,read_subject_id,
      last_read_revision_json,read_at::text,manual_unread,state_version,updated_at::text FROM agent_attention_read_states WHERE user_id=$1
      AND ($2::text IS NULL OR (space_id=$2 AND ((work_kind=$3 AND work_source_id=$4)
        OR (read_subject_kind='message' AND read_subject_id=ANY($5::varchar[]))
        OR (read_subject_kind='run_result' AND read_subject_id=ANY($6::varchar[])))))`,
    [userId, target?.space_id ?? null, target?.identity.kind ?? null, target?.identity.source_id ?? null, messageIds, mergeNoticeRunIds]);
    return reads.rows;
  }

  async facts(
    userId: string,
    target?: WorkTarget,
    purpose: "display" | "read_state" = "display",
    options?: {
      selectedRunIds?: readonly string[]; includeReads?: boolean;
      /** Runs already loaded for this viewer. The whole query still runs, with every
       * access predicate, but a row it returns unchanged is not sent and parsed
       * again: the object given here stands for it. */
      previousRuns?: readonly RunFact[];
    },
  ): Promise<{
    runs: RunFact[];
    tasks: TaskFact[];
    reads: StoredRead[];
    extras: ExtraSubject[];
    activity: OwnActivity[];
    integrations: Map<string, ConversationIntegrationSummary>;
    /** Only Runs absent from `runs`: they are never named past this point. */
    unreadable: ActiveSession[];
  }> {
    const selectedIds = options?.selectedRunIds !== undefined
      ? [...options.selectedRunIds]
      : target ? await this.targetRunIds(userId, target) : null;
    if (selectedIds && selectedIds.length === 0) {
      return { runs: [], tasks: [], reads: [], extras: [], activity: [], integrations: new Map(), unreadable: [] };
    }
    const previous = new Map(options?.previousRuns?.map(run => [run.id, run]));
    const loaded = await this.db.query<RunFact & { fact_ids: string[] | null }>(`WITH readable AS MATERIALIZED (
      SELECT r.id,r.space_id,r.execution_kind,r.agent_id,r.status,r.status_version,r.owner_user_id,r.instructed_by_user_id,
        r.project_id,r.session_id,r.parent_run_id,r.root_run_id,r.cause_run_id,r.delegation_id,
        r.trigger_origin,r.run_role,r.run_group_id,r.created_at,r.started_at,r.ended_at,r.runtime_key,
        fields.contract->>'workspace_merge_change_set_id' IS NOT NULL AS is_workspace_merge,
        jsonb_build_object('waiting_for_quota',fields.output->'waiting_for_quota' IS NOT NULL,
          'waiting_for_turn',fields.output->'waiting_for_turn' IS NOT NULL) AS wait_flags,
        fields.output->'waiting_for_results'->>'scope' AS wait_scope,
        fields.output->'waiting_for_results'->'depends_on_run_ids' AS dependencies,
        CASE WHEN fields.contract->'source'->>'kind' IS NOT NULL THEN jsonb_build_object('kind',fields.contract->'source'->>'kind','id',fields.contract->'source'->>'id') END AS contract_source,
        ${BACKGROUND_FIELDS},
        fields.contract->>'workspace_merge_change_set_id' AS workspace_merge_change_set_id,
        fields.turn->>'retry_of_run_id' AS retry_of_run_id,
        fields.turn->>'schema_version'='chat_turn.v1' AS is_chat_turn,
        fields.turn->>'user_message_id' AS asked_message_id,
        r.error_json->>'authorization_request_id' AS authorization_request_id,
        r.error_json->>'supervisor_review'='true' AS supervisor_review,
        ${level("run", "r")} AS effective_level
      FROM runs r
      -- Keep large JSON values local to this Run. Empty paths return the
      -- original JSONB value, detoasted once for all the small fields below.
      CROSS JOIN LATERAL (
        SELECT r.output_json #> '{}' AS output, r.model_override_json->'chat_turn' AS turn,
               r.contract_snapshot_json #> '{}' AS contract OFFSET 0
      ) fields
      WHERE ${runRowReadSql("$1")} AND ($2::varchar[] IS NULL OR r.id=ANY($2))
    ),
    session_refs AS (
      SELECT DISTINCT r.space_id,r.session_id
      FROM readable r WHERE r.session_id IS NOT NULL
      UNION
      SELECT DISTINCT g.space_id,g.session_id
      FROM readable r
      JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
      WHERE g.session_id IS NOT NULL
    ),
    session_meta AS MATERIALIZED (
      SELECT s.space_id,s.id,s.project_id,s.room_id,s.title,
        -- Session metadata can hold megabytes of Note receipts. Read these
        -- flags once per referenced Session, including on targeted reads.
        (s.metadata_json->'wechat_personal'='true'::jsonb
          OR s.metadata_json->'private_participant'='true'::jsonb) AS excluded,
        COALESCE(${attentionSessionReadSql('s', '$1')},false) AS readable,
        path_head.path_depth AS head_path_depth,
        path_head.branch_path AS head_branch_path
      FROM session_refs ref
      JOIN sessions s ON s.space_id=ref.space_id AND s.id=ref.session_id
      LEFT JOIN messages path_head
        ON path_head.id=s.head_message_id
       AND path_head.space_id=s.space_id
       AND path_head.session_id=s.id
    ),
    facts AS MATERIALIZED (SELECT r.id,r.space_id,r.execution_kind,r.agent_id,r.status,r.status_version,r.owner_user_id,r.instructed_by_user_id,
      CASE WHEN r.effective_level='full' THEN left(agent.name,500) END AS agent_name,r.runtime_key,
      COALESCE(r.project_id,g.project_id,s.project_id) AS project_id,project.name AS project_name,r.session_id,r.parent_run_id,r.root_run_id,r.cause_run_id,r.delegation_id,
      r.trigger_origin,r.run_role,r.run_group_id,r.contract_source,r.reading_background,r.domain_background,
      r.workspace_merge_change_set_id IS NOT NULL AS workspace_merge_run,
      COALESCE(origin.automation_id,workflow_origin.automation_id) AS automation_id,COALESCE(origin.workflow_execution_id,workflow_origin.id) AS workflow_execution_id,ac.id AS autonomy_candidate_id,ac.launch_tick_id AS autonomy_tick_id,
      COALESCE((r.wait_flags->>'waiting_for_quota')::boolean,false) AS wait_quota,COALESCE((r.wait_flags->>'waiting_for_turn')::boolean,false) AS wait_turn,
      r.wait_scope,
      r.is_workspace_merge,
      ${ROUTINE_BACKGROUND_SQL} AS routine_background,
      CASE WHEN jsonb_typeof(r.dependencies)='array' THEN r.dependencies ELSE '[]'::jsonb END AS dependency_run_ids,
      r.effective_level AS access_level,r.created_at::text,r.started_at::text,r.ended_at::text,
      CASE WHEN g.id IS NOT NULL THEN jsonb_build_object('id',g.id,'session_id',g.session_id) END AS "group",
      COALESCE(g.room_id,s.room_id) AS room_id,
      CASE WHEN r.effective_level='full'
        AND (COALESCE(g.session_id,r.session_id) IS NULL OR COALESCE(s.readable,false))
        THEN left(g.title,500) END AS group_title,
      CASE WHEN r.effective_level='full' AND COALESCE(s.readable,false) THEN left(s.title,500) END AS session_title,
      COALESCE(s.readable,false) AS session_readable,
      COALESCE(links.task_ids,'{}') AS task_ids, links.role AS task_run_role,
      CASE WHEN r.contract_source->>'kind'='task' THEN r.contract_source->>'id' END AS contract_task_id,
      plan_link.source_task_id AS plan_task_id,plan_link.plan_id,plan_link.plan_node_id,
      gm.role AS task_role,a.id AS attempt_id,a.ended_at::text AS result_at,
      r.retry_of_run_id,
      ${RETRY_SUPERSEDED_SQL} AS retry_superseded,
      pending_authorization.id AS authorization_request_id,
      (r.authorization_request_id IS NULL OR pending_authorization.id IS NOT NULL) AS authorization_pending,
      COALESCE(r.supervisor_review,false) AS supervisor_review,
      COALESCE(m.id,merge_notice.id) AS message_id,COALESCE(m.created_at,merge_notice.created_at)::text AS message_at,
      CASE WHEN m.id IS NOT NULL THEN m.session_id=COALESCE(r.session_id,g.session_id)
           ELSE COALESCE(merge_notice.id,asked.id) IS NOT NULL END AS in_transcript,
      CASE WHEN m.id IS NULL THEN merge_notice.outcome END AS workspace_merge_outcome,
      CASE WHEN m.id IS NOT NULL THEN ${replyRevisionSql("m", "a.id")}
           WHEN merge_notice.id IS NOT NULL THEN merge_notice.revision END AS message_revision,
      ${openHumanQuestionSql("m", "r")} AS question_open,
      COALESCE(r.instructed_by_user_id,r.owner_user_id) AS question_user_id,
      completion.status AS chat_completed,
      COALESCE(r.is_chat_turn,false) AS is_chat_turn,
      (EXISTS (SELECT 1 FROM run_delegations d
        WHERE d.space_id=r.space_id AND d.parent_run_id=r.id AND d.status IN ('requested','queued','running'))
       OR (g.room_id IS NULL AND EXISTS (SELECT 1 FROM run_delegations d
         WHERE d.space_id=r.space_id AND d.group_id=g.id AND d.status IN ('requested','queued','running')))
       OR COALESCE(room_handoff.pending,false)) AS pending_delegations,
      COALESCE(room_handoff.later_continuation,false) AS superseded_by_delegation_continuation
    FROM readable r
    LEFT JOIN agents agent ON agent.id=r.agent_id AND agent.space_id=r.space_id
    LEFT JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
    LEFT JOIN session_meta s ON s.id=COALESCE(g.session_id,r.session_id) AND s.space_id=r.space_id
    LEFT JOIN session_meta r_session ON r_session.id=r.session_id AND r_session.space_id=r.space_id
    LEFT JOIN LATERAL (
      SELECT bool_or(EXISTS (SELECT 1 FROM run_delegations d
        WHERE d.space_id=related.space_id AND d.group_id=related.id AND (
          d.status IN ('requested','queued','running') OR EXISTS (
            SELECT 1 FROM jobs retry WHERE retry.space_id=d.space_id
              AND retry.job_type='room_delegation_completion_retry'
              AND retry.status IN ('pending','claimed','running')
              AND retry.payload_json->>'delegation_id'=d.id)))) AS pending,
        bool_or((related.created_at,related.id)>(g.created_at,g.id) AND EXISTS (
          SELECT 1 FROM messages trigger WHERE trigger.space_id=related.space_id AND trigger.id=related.trigger_message_id
            AND trigger.metadata_json->>'continuation_event_kind'='agent_delegation_result')) AS later_continuation
      FROM agent_run_groups related
      WHERE g.room_id IS NOT NULL AND g.session_id IS NOT NULL AND r.delegation_id IS NULL
        AND (g.budget_json->>'container_group_id' IS NOT NULL OR EXISTS (
          SELECT 1 FROM run_delegations initial WHERE initial.space_id=g.space_id AND initial.group_id=g.id))
        AND related.space_id=g.space_id AND related.room_id=g.room_id AND related.session_id=g.session_id
        AND COALESCE(related.budget_json->>'container_group_id',related.id)=COALESCE(g.budget_json->>'container_group_id',g.id)
    ) room_handoff ON true
    LEFT JOIN projects project ON project.id=COALESCE(r.project_id,g.project_id,s.project_id)
      AND project.space_id=r.space_id AND ${projectReadAccessSql("project.space_id", "project.id", "$1")}
    ${ORIGIN_JOINS}
    LEFT JOIN LATERAL (SELECT candidate.id,candidate.launch_tick_id FROM autonomy_candidates candidate
      WHERE candidate.run_id=r.id AND candidate.space_id=r.space_id ORDER BY candidate.id LIMIT 1) ac ON true
    LEFT JOIN authorization_requests pending_authorization ON pending_authorization.id=r.authorization_request_id
      AND pending_authorization.space_id=r.space_id AND pending_authorization.run_id=r.id AND pending_authorization.status='pending'
    LEFT JOIN agent_run_group_members gm ON gm.group_id=r.run_group_id AND gm.agent_id=r.agent_id AND gm.space_id=r.space_id
    ${TASK_LINK_JOINS}
    LEFT JOIN LATERAL (SELECT ra.id,ra.ended_at FROM run_attempts ra
      WHERE ra.space_id=r.space_id AND ra.run_id=r.id ORDER BY ra.attempt_number DESC LIMIT 1) a ON true
    LEFT JOIN messages m ON m.run_id=r.id AND m.space_id=r.space_id AND m.role='assistant'
      AND r.effective_level='full'
      AND ((m.session_id=s.id AND COALESCE(s.readable,false))
        OR (m.session_id IS DISTINCT FROM s.id AND EXISTS (
          SELECT 1 FROM sessions message_session
          WHERE message_session.id=m.session_id AND message_session.space_id=m.space_id
            AND ${attentionSessionReadSql('message_session', '$1')}
        )))
      AND ${visibleRoomTranscriptAgainstHeadSql({
      alias: "m",
      headDepthExpr: "r_session.head_path_depth",
      headBranchExpr: "r_session.head_branch_path"
    })}
    LEFT JOIN LATERAL (
      SELECT notice.id,notice.created_at,details.payload->>'outcome' AS outcome,
        md5(notice.content || details.payload::text) AS revision
      FROM messages notice
      CROSS JOIN LATERAL (SELECT notice.metadata_json->'execution_details' AS payload) details
      WHERE r.workspace_merge_change_set_id IS NOT NULL AND r.effective_level='full' AND m.id IS NULL
        AND COALESCE(s.readable,false)
        AND notice.space_id=r.space_id AND notice.session_id=r.session_id AND notice.role='system'
        AND notice.metadata_json->>'room_display'='system_notice' AND notice.metadata_json->>'execution_event'='workspace_integration'
        AND details.payload->>'schema_version'='workspace_integration_notice.v1'
        AND details.payload->>'run_id'=r.id AND details.payload->>'change_set_id'=r.workspace_merge_change_set_id
        AND details.payload->>'outcome' IN ('integrated','no_changes','conflict','verification_failed','failed')
        AND ${visibleRoomTranscriptAgainstHeadSql({
          alias: 'notice',
          headDepthExpr: 'r_session.head_path_depth',
          headBranchExpr: 'r_session.head_branch_path'
        })}
      ORDER BY notice.path_depth DESC,notice.id DESC LIMIT 1
    ) merge_notice ON true
    -- A turn without a reply is shown under the message that asked for it, and only there.
    LEFT JOIN LATERAL (
      SELECT message.id FROM messages message
      WHERE r.effective_level='full' AND m.id IS NULL AND COALESCE(s.readable,false)
        AND message.id=r.asked_message_id AND message.space_id=r.space_id AND message.session_id=r.session_id
        AND ${messageStartedRunSql("message", "r.id")}
        AND ${visibleRoomTranscriptAgainstHeadSql({
          alias: 'message',
          headDepthExpr: 'r_session.head_path_depth',
          headBranchExpr: 'r_session.head_branch_path'
        })}
      LIMIT 1
    ) asked ON true
    LEFT JOIN LATERAL (SELECT e.status FROM run_events e
      WHERE r.is_chat_turn AND r.status IN ('succeeded','degraded')
        AND e.space_id=r.space_id AND e.run_id=r.id
        AND e.event_type='chat_completed' ORDER BY e.event_index DESC LIMIT 1) completion ON true
    -- Only the Run's own Session controls exclusion. A detached Run or
    -- missing flag still participates, regardless of the group Session.
    WHERE r_session.excluded IS NOT TRUE
    ), versioned AS MATERIALIZED (SELECT facts.*,md5(facts::text) AS fact_version FROM facts)
    -- The complete order is one value on the first row. Joined to every row it would be
    -- sorted with each of them, which grows with the square of the history.
    SELECT changed.*,CASE WHEN row_number() OVER (ORDER BY changed.id)=1
      THEN (SELECT COALESCE(jsonb_agg(id ORDER BY id),'[]') FROM versioned) END AS fact_ids
    FROM (SELECT 1) one
    LEFT JOIN versioned changed ON ($3::jsonb->>changed.id) IS DISTINCT FROM changed.fact_version
    ORDER BY changed.id`, [userId, selectedIds, JSON.stringify(Object.fromEntries([...previous].map(([id, run]) => [id, run.fact_version])))]);
    const { fact_ids: order, ...first } = loaded.rows[0]!;
    // Without a changed row the one row returned carries only the order.
    const changed = new Map<string, RunFact>((first.id ? [first, ...loaded.rows.slice(1)] : []).map(run => [run.id, run]));
    const runs = { rows: order!.map(id => changed.get(id) ?? previous.get(id)!) };
    // Authorize referenced dependencies in one batch, independently of target membership.
    const declared = (run: RunFact) => declaredDependencies.get(run) ?? run.dependency_run_ids;
    const dependencyIds = [...new Set(runs.rows.flatMap(declared))];
    if (dependencyIds.length) {
      const dependencies = await this.db.query<{ id: string; space_id: string }>(
        `SELECT r.id,r.space_id FROM runs r WHERE r.id=ANY($2::varchar[]) AND ${runReadSql("$1")}`,
        [userId, dependencyIds]);
      const readableDependencies = new Map(dependencies.rows.map(run => [run.id, run.space_id]));
      runs.rows = runs.rows.map(run => {
        const all = declared(run);
        if (!all.length) return run;
        const checked = { ...run, dependency_run_ids: all.filter(id => readableDependencies.get(id) === run.space_id) };
        declaredDependencies.set(checked, all);
        return checked;
      });
    }
    const runIds = runs.rows.map(run => run.id);
    const taskIds = [...new Set(runs.rows.flatMap(run => [...(run.task_ids ?? []), ...(run.plan_task_id ? [run.plan_task_id] : [])]))];
    const tasks = taskIds.length ? await this.db.query<TaskFact>(`SELECT t.id,t.space_id,t.project_id,
      CASE WHEN ${projectReadAccessSql("p.space_id", "p.id", "$1")} THEN p.name END AS project_name,left(t.title,500) AS title,t.status,
      t.completed_at::text,t.updated_at::text,t.source_run_id,
      ${responsibleUserSql("t", "p")} AS responsible_user_id,
      ${responsibleAgentSql("t")} AS responsible_agent_id,
      ${level("task", "t")} AS access_level
      FROM tasks t LEFT JOIN projects p ON p.id=t.project_id AND p.space_id=t.space_id
      WHERE t.deleted_at IS NULL AND t.id=ANY($2::varchar[]) AND ${contentReadSql("task", "t", "$1")}`, [userId, taskIds]) : { rows: [] as TaskFact[] };
    const reads = options?.includeReads === false
      ? []
      : await this.readStatesForRuns(userId, target, runs.rows);
    const extras = runIds.length || taskIds.length ? await this.db.query<ExtraSubject>(`SELECT p.created_by_run_id AS run_id,NULL::text AS task_id,p.space_id,
      jsonb_build_object('kind','proposal','schema_version',1,'proposal_id',p.id,'revision',p.updated_at::text) AS subject,
      jsonb_build_object('kind','proposal','proposal_id',p.id,'responsible',
        jsonb_build_object('kind',CASE WHEN COALESCE(r.instructed_by_user_id,r.owner_user_id) IS NOT NULL THEN 'user' END,
          'id',COALESCE(r.instructed_by_user_id,r.owner_user_id),'display_name',NULL)) AS reason,p.updated_at::text AS at,p.expires_at::text AS expires_at
      -- Drive from pending proposals. The joined Run supplies the inherited
      -- Room gate for both the proposal and its authorizing Run.
      FROM proposals p JOIN LATERAL (
        SELECT * FROM runs WHERE id=p.created_by_run_id AND space_id=p.space_id OFFSET 0
      ) r ON true
      WHERE p.created_by_run_id=ANY($3::varchar[]) AND p.status='pending' AND (p.expires_at IS NULL OR p.expires_at>now())
        AND (p.proposal_type <> 'gmail_digest_create' OR p.payload_json->>'kind' IS DISTINCT FROM 'application'
          OR EXISTS (SELECT 1 FROM gmail_connections c
            WHERE c.id=p.payload_json->>'connection_id' AND c.space_id=p.space_id
              AND c.status='active' AND c.agent_read_enabled
              AND c.generation::text=p.payload_json->>'connection_generation'))
        AND ${contentReadSql("proposal", "p", "$1")} AND ${runRowReadSql("$1")}
        AND ${level("proposal", "p")}='full' AND ${level("run", "r")}='full'
      UNION ALL
      SELECT NULL,m.task_id,m.space_id,
        jsonb_build_object('kind','task_merge','schema_version',1,'merge_id',m.id,'revision',m.updated_at::text),
        jsonb_build_object('kind','task_merge','task_id',m.task_id,'merge_id',m.id,'code',e.data_json->>'reason',
          'responsible',jsonb_build_object('kind','user','id',m.requested_by_user_id,'display_name',NULL)),m.updated_at::text,NULL::text
      FROM task_merges m JOIN tasks t ON t.id=m.task_id AND t.space_id=m.space_id
      JOIN LATERAL (SELECT data_json FROM project_work_events e
        WHERE e.space_id=m.space_id AND e.subject_id=m.task_id AND e.event_kind='task.merge_blocked'
          AND e.data_json->>'merge_id'=m.id ORDER BY e.created_at DESC LIMIT 1) e ON true
      WHERE m.task_id=ANY($4::varchar[]) AND m.status=ANY($2::text[]) AND t.deleted_at IS NULL
        AND ${contentReadSql("task", "t", "$1")} AND ${level("task", "t")}='full'`, [userId, STOPPED_MERGE_STATUSES, runIds, taskIds]) : { rows: [] as ExtraSubject[] };
    // Read receipts need the authorized subjects and their revisions. Neither the
    // activity ordering nor the workspace badge contributes to a read decision.
    const subjects = { runs: runs.rows, tasks: tasks.rows, reads, extras: extras.rows };
    if (purpose === "read_state") return { ...subjects, activity: [], integrations: new Map(), unreadable: [] };
    const sessionKeys = [...new Map(runs.rows.flatMap(run => [run.session_id, run.group?.session_id]
      .flatMap(id => id ? [[`${run.space_id}:${id}`, [run.space_id, id]] as const] : []))).values()];
    // Keyed by (space_id, session_id) so each Session probes ix_messages_space_session_created.
    // A scheduled private Gmail turn uses a user-role prompt, but the viewer did not send it.
    const activity = sessionKeys.length ? await this.db.query<OwnActivity>(`SELECT k.space_id,k.session_id,max(m.created_at)::text AS at
      FROM unnest($2::varchar[],$3::varchar[]) k(space_id,session_id)
      JOIN messages m ON m.space_id=k.space_id AND m.session_id=k.session_id AND m.user_id=$1 AND m.role='user'
        AND NOT (COALESCE(m.metadata_json,'{}'::jsonb) ? 'gmail_digest')
      GROUP BY k.space_id,k.session_id`, [userId, sessionKeys.map(([space]) => space), sessionKeys.map(([, session]) => session)]) : { rows: [] as OwnActivity[] };
    return {
      ...subjects,
      activity: activity.rows,
      integrations: await this.integrations(userId, runs.rows),
      unreadable: await this.unreadableActiveSessions(userId, target?.space_id ?? null, runs.rows)
    };
  }

  /** The merge each readable Project conversation of these Runs has to name. */
  integrations(userId: string, runs: readonly RunFact[]) {
    return conversationIntegrationSummaries(this.db, userId, [...new Map(runs.flatMap(run => {
      const session = run.group?.session_id ?? run.session_id;
      return session && run.session_readable && run.project_id
        ? [[integrationSessionKey(run.space_id, session), [run.space_id, session]] as const] : [];
    })).values()]);
  }

  /**
   * What the authorized Runs cannot say about a readable conversation: that an
   * Agent the viewer may not read is still unfinished there. The Session gate
   * decides which conversations are looked at; Runs already in `known` are
   * dropped, and so are the ones that are not current work (`hiddenCurrentRuns`).
   * No status or reason leaves here, so a caller learns nothing but that a
   * conversation is active.
   */
  async unreadableActiveSessions(userId: string, spaceId: string | null, known: readonly RunFact[]): Promise<ActiveSession[]> {
    const result = await this.db.query<ActiveSession & { id: string }>(`SELECT r.id,r.space_id,s.id AS session_id
      FROM runs r
      LEFT JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
      JOIN sessions s ON s.space_id=r.space_id AND s.id=COALESCE(g.session_id,r.session_id)
      WHERE r.status=ANY($2::varchar[]) AND r.execution_kind='agent' AND ($3::varchar IS NULL OR r.space_id=$3)
        AND EXISTS (SELECT 1 FROM space_memberships viewer
          WHERE viewer.space_id=r.space_id AND viewer.user_id=$1 AND viewer.status='active')
        AND s.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
        AND s.metadata_json->'private_participant' IS DISTINCT FROM 'true'::jsonb
        AND ${attentionSessionReadSql("s", "$1")}
      ORDER BY r.id`, [userId, UNFINISHED_STATUSES, spaceId]);
    const readable = new Set(known.map(run => run.id));
    const hidden = result.rows.filter(run => !readable.has(run.id));
    if (!hidden.length) return [];
    const current = await this.hiddenCurrentRuns(userId, hidden.map(run => run.id));
    return hidden.flatMap(({ id, ...session }) => current.has(id) ? [session] : []);
  }

  /**
   * Which of these unreadable Runs are current work, by the rules readable ones
   * follow. Reads only origin and lineage: the Runs, their direct retries and
   * every ancestor, whoever may read those. A Task counts only when the viewer
   * can read it, as in their list, and an unreadable Run never needs the viewer.
   */
  private async hiddenCurrentRuns(userId: string, ids: readonly string[]): Promise<Set<string>> {
    const { rows } = await this.db.query<CurrentRunFacts & { readable_task_ids: string[] }>(`WITH RECURSIVE lineage(id) AS (
      SELECT seed.id FROM (
        SELECT unnest($2::text[]) AS id
        UNION SELECT retry.id::text FROM unnest($2::text[]) replaced(id)
          JOIN runs origin ON origin.id=replaced.id
          CROSS JOIN LATERAL (SELECT id FROM runs WHERE space_id=origin.space_id
            AND model_override_json->'chat_turn'->>'retry_of_run_id'=origin.id OFFSET 0) retry
      ) seed
      UNION
      SELECT ancestor.id FROM lineage
      CROSS JOIN LATERAL (SELECT * FROM runs WHERE id=lineage.id OFFSET 0) r
      CROSS JOIN LATERAL unnest(ARRAY[r.parent_run_id,r.root_run_id,r.cause_run_id,
        r.model_override_json->'chat_turn'->>'retry_of_run_id']::text[]) ancestor(id)
      WHERE ancestor.id IS NOT NULL
    ), members AS MATERIALIZED (
      SELECT r.id,r.space_id,r.execution_kind,r.session_id,r.parent_run_id,r.root_run_id,r.cause_run_id,r.delegation_id,
        r.trigger_origin,r.run_group_id,r.model_override_json->'chat_turn'->>'retry_of_run_id' AS retry_of_run_id,
        fields.contract->>'workspace_merge_change_set_id' IS NOT NULL AS is_workspace_merge,
        CASE WHEN fields.contract->'source'->>'kind'='task' THEN fields.contract->'source'->>'id' END AS contract_task_id,
        ${BACKGROUND_FIELDS}
      FROM lineage JOIN runs r ON r.id=lineage.id
      CROSS JOIN LATERAL (SELECT r.contract_snapshot_json #> '{}' AS contract OFFSET 0) fields
    )
    SELECT r.id,r.space_id,r.execution_kind,r.session_id,r.parent_run_id,r.root_run_id,r.cause_run_id,r.delegation_id,
      r.trigger_origin,r.retry_of_run_id,r.is_workspace_merge,r.contract_task_id,
      CASE WHEN g.id IS NOT NULL THEN jsonb_build_object('id',g.id,'session_id',g.session_id) END AS "group",
      COALESCE(links.task_ids,'{}') AS task_ids,plan_link.source_task_id AS plan_task_id,
      ARRAY(SELECT t.id FROM tasks t WHERE t.space_id=r.space_id AND t.deleted_at IS NULL
        AND (t.id=ANY(links.task_ids) OR t.id=plan_link.source_task_id)
        AND ${contentReadSql("task", "t", "$1")}) AS readable_task_ids,
      r.domain_background,${ROUTINE_BACKGROUND_SQL} AS routine_background,
      ${RETRY_SUPERSEDED_SQL} AS retry_superseded
    FROM members r
    LEFT JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id
    ${ORIGIN_JOINS}
    ${TASK_LINK_JOINS}
    ORDER BY r.id`, [userId, ids]);
    const readableTasks = new Set(rows.flatMap(run => run.readable_task_ids.map(id => `${run.space_id}:${id}`)));
    const rules = currentRunRules(rows, {
      hasWork: (run, identity) => identity.kind !== "task" || readableTasks.has(`${run.space_id}:${identity.source_id}`),
      needsViewer: () => false,
    });
    return new Set(ids.filter(id => { const run = rules.byId.get(id); return run && rules.current(run); }));
  }

  /** Sort/count/page over application-projected summaries; source eligibility is not pushed down. */
  async page(candidates: AgentWorkItem[], query: AgentAttentionQuery, now: string, shape = firstWorkPage): Promise<AgentAttentionPage> {
    return (await this.pageWithSignals(candidates, query, now, false, shape)).page;
  }

  async pageWithSignals(candidates: AgentWorkItem[], query: AgentAttentionQuery, now: string, includeSignals = true, shape = firstWorkPage) {
    const filter = createHash("sha256").update(JSON.stringify({
      scope: query.scope,
      space: query.space_id ?? null,
      project: query.project_id ?? null,
      group: query.group ?? null,
      view: query.view,
      since: query.since ?? null,
      until: query.until ?? null
    })).digest("hex");
    let cursor: {
      rank: number;
      at: string;
      key: string;
      filter: string;
    } | null = null;
    if (query.cursor) {
      try {
        cursor = JSON.parse(Buffer.from(query.cursor, "base64url").toString());
        if (!cursor || cursor.filter !== filter || !Number.isInteger(cursor.rank) || !Number.isFinite(Date.parse(cursor.at)) || typeof cursor.key !== "string") throw new Error();
      } catch {
        throw new HttpError(422, "Invalid attention cursor");
      }
    }
    const byKey = new Map(candidates.map(item => [item.work_key, item]));
    const ordering = candidates.map(item => {
      const { work_key, identity, group, mine, last_activity_at, unread, space_id, project_id } = item;
      return { work_key, kind: identity.kind, group, mine, last_activity_at, unread, space_id, project_id,
        ...(includeSignals ? { unread_prompt: workPromptsUnread(item) } : {}) };
    });
    const result = await this.db.query<{
      items: string[];
      counts: AgentAttentionPage["counts"];
      next_cursor: string | null;
      unread_count: number;
      eligible_keys: string[];
      visible_keys: string[];
    }>(`
      WITH candidates AS (SELECT value AS item FROM jsonb_array_elements($1::jsonb)),
      visible AS (
        SELECT item, array_position(ARRAY['needs_you','recently_finished','working','waiting','idle'],item->>'group') AS rank,
          (item->>'last_activity_at')::timestamptz AS at,item->>'work_key' AS key
        FROM candidates WHERE ($3::text IS NULL OR item->>'space_id'=$3)
          AND ($4::text IS NULL OR item->>'project_id'=$4)
          AND ($5::text='history' OR item->>'group' IN ('needs_you','working','waiting') OR (item->>'unread')::boolean
            OR (item->>'kind' <> 'run' AND (item->>'last_activity_at')::timestamptz >= $6::timestamptz - interval '${ATTENTION_RETENTION_HOURS} hours'))
          AND ($7::timestamptz IS NULL OR (item->>'last_activity_at')::timestamptz >= $7)
          AND ($8::timestamptz IS NULL OR (item->>'last_activity_at')::timestamptz < $8)
      ), eligible AS MATERIALIZED (
        SELECT * FROM visible WHERE $2::text='all_visible' OR (item->>'mine')::boolean
      ), numbered AS (
        SELECT * FROM eligible WHERE ($9::text IS NULL OR item->>'group'=$9)
          AND ($10::int IS NULL OR rank>$10 OR (rank=$10 AND at<$11::timestamptz)
            OR (rank=$10 AND at=$11::timestamptz AND key>$12))
        ORDER BY rank,at DESC,key LIMIT $13
      )
      SELECT COALESCE((SELECT jsonb_agg(key ORDER BY rank,at DESC,key) FROM numbered),'[]') AS items,
        (SELECT jsonb_build_object('needs_you',count(*) FILTER(WHERE item->>'group'='needs_you'),
          'recently_finished',count(*) FILTER(WHERE item->>'group'='recently_finished'),
          'working',count(*) FILTER(WHERE item->>'group'='working'),
          'waiting',count(*) FILTER(WHERE item->>'group'='waiting'),
          'idle',count(*) FILTER(WHERE item->>'group'='idle')) FROM eligible) AS counts,
        ${includeSignals ? `(SELECT count(*)::int FROM eligible WHERE (item->>'unread_prompt')::boolean) AS unread_count,
        COALESCE((SELECT jsonb_agg(key ORDER BY key) FROM visible),'[]') AS visible_keys,
        COALESCE((SELECT jsonb_agg(key ORDER BY key) FROM eligible),'[]') AS eligible_keys` : "0 AS unread_count, '[]'::jsonb AS eligible_keys"}`, [JSON.stringify(ordering), query.scope, query.space_id ?? null, query.project_id ?? null, query.view, now, query.since ?? null, query.until ?? null, query.group ?? null, cursor?.rank ?? null, cursor?.at ?? null, cursor?.key ?? null, query.limit + 1]);
    const { items: keys, counts } = result.rows[0]!;
    const hasMore = keys.length > query.limit;
    const items = keys.slice(0, query.limit).map(key => shape(byKey.get(key)!));
    const last = items.at(-1);
    const next = hasMore && last ? Buffer.from(JSON.stringify({
      rank: ["needs_you", "recently_finished", "working", "waiting", "idle"].indexOf(last.group) + 1,
      at: last.last_activity_at,
      key: last.work_key,
      filter
    })).toString("base64url") : null;
    return { page: { items, counts, next_cursor: next, as_of: now } satisfies AgentAttentionPage,
      unread_count: result.rows[0]!.unread_count, eligible_keys: result.rows[0]!.eligible_keys, visible_keys: result.rows[0]!.visible_keys };
  }
  /** Version zero only creates an absent row. A positive version only updates
   * that exact row. Return successes so a view can reconcile partial conflicts. */
  async writeReads(userId: string, inputs: AgentAttentionReadRequest[]): Promise<StoredRead[]> {
    if (!inputs.length) return [];
    const decisions = inputs.map(input => ({
      id: randomUUID(), space_id: input.space_id, work_kind: input.identity.kind, work_source_id: input.identity.source_id,
      read_subject_kind: input.subject.kind, read_subject_id: subjectId(input.subject), revision: input.subject,
      manual_unread: input.action === "unread", state_version: input.state_version,
    }));
    const result = await this.db.query<StoredRead>(`WITH requested AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset($2::jsonb) AS decision(id varchar, space_id varchar, work_kind varchar,
        work_source_id varchar, read_subject_kind varchar, read_subject_id varchar, revision jsonb,
        manual_unread boolean, state_version integer)
    ), created AS (
      INSERT INTO agent_attention_read_states
        (id,user_id,space_id,work_kind,work_source_id,read_subject_kind,read_subject_id,last_read_revision_json,read_at,manual_unread,state_version)
      SELECT id,$1,space_id,work_kind,work_source_id,read_subject_kind,read_subject_id,
        CASE WHEN NOT manual_unread THEN revision END,CASE WHEN NOT manual_unread THEN now() END,manual_unread,1
      FROM requested WHERE state_version=0
      ORDER BY space_id, work_kind, work_source_id, read_subject_kind, read_subject_id
      ON CONFLICT (user_id,space_id,work_kind,work_source_id,read_subject_kind,read_subject_id) DO NOTHING
      RETURNING *
    ), changed AS (
      UPDATE agent_attention_read_states s SET
        last_read_revision_json=CASE WHEN d.manual_unread THEN s.last_read_revision_json ELSE d.revision END,
        read_at=CASE WHEN d.manual_unread THEN s.read_at ELSE now() END,
        manual_unread=d.manual_unread,state_version=s.state_version+1,updated_at=now()
      FROM requested d WHERE d.state_version>0 AND s.state_version=d.state_version AND s.user_id=$1
        AND s.space_id=d.space_id AND s.work_kind=d.work_kind AND s.work_source_id=d.work_source_id
        AND s.read_subject_kind=d.read_subject_kind AND s.read_subject_id=d.read_subject_id
      RETURNING s.*
    )
    SELECT space_id,work_kind,work_source_id,read_subject_kind,read_subject_id,
      last_read_revision_json,read_at::text,manual_unread,state_version,updated_at::text
    FROM (SELECT * FROM created UNION ALL SELECT * FROM changed) stored`, [userId, JSON.stringify(decisions)]);
    return result.rows;
  }
}
