import { BROWSER_INTERACTION_ACTION, BROWSER_PAGE_ACTION, BrowserSettingsSchema, TaskScheduleDateSchema } from "@rainver/protocol";
import { artifactExportAvailable } from "../artifacts/repository.js";
import type { ServerConfig } from "../../config.js";
import {TaskControlError} from './controlErrors.js';
import { selectBoardColumn, taskColumnPlacement } from "./boardColumns.js";
import { TASK_STATUSES as PROTOCOL_TASK_STATUSES } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "../../db/pool.js";
import {
  HttpError,
  countFromRow,
  escapeLikePattern,
  numberValue,
  objectValue,
  optionalObject,
  optionalString,
  page,
  requiredString,
  toDbDate,
  withQueryableTransaction,
  withReadSnapshot,
  type SpaceUserIdentity,
  type Queryable, dateIso } from "../routeUtils/common.js";
import { PgRunRepository } from "../runs/repository.js";
import { domainRunAccessLevel } from "../runs/runAccessProjection.js";
import { PERSON_STARTED_TRIGGER_ORIGIN, assertPersonStartedRunRequest } from "../runs/runRepositoryHelpers.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { assertBudgetSourcesAvailable } from "../runs/budgetEnforcement.js";
import { contractRouteHints, budgetSourcesFromPolicy, type RunBudgetSource } from "../runs/contractSnapshot.js";
import { runToOut, runViewFor } from "../runs/runReadModel.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { projectFolderReadAccessSql } from "../projectFolders/access.js";
import { taskReadableSql } from "./releaseGate.js";
import { resolveRunRemoteness } from "../runs/runRemoteness.js";
import { PgUsageRepository } from "../usage/repository.js";
import {
  artifactReadSql,
  contentAccessLevelSql,
  contentReadSql,
  projectReadAccessSql,
  proposalReadSql,
  runInheritedReadSql,
  runReadSql,
} from "../access/contentAccessSql.js";
import { recordDetailRead } from "../contentAccess/audit.js";
import { isContentVisibility } from "../access/contentAccessTypes.js";
import { assertProjectWriterForMutation, lockActiveProjectForMutation } from "../projects/access.js";
import { lockTaskWriteClosure } from "./taskReferenceLocks.js";
import { getLocalCliRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { hostInstallationIds } from "../hosts/capabilities.js";
import { PgWorkspaceLocationRepository } from "../projectFolders/workspaceLocations.js";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { enqueueTaskBranchDeletes } from "../hosts/taskBranchJobs.js";
import { enqueueTaskMerges, withdrawTaskMerges } from "../hosts/taskMerges.js";
import { admitAgentOriginRun } from "../rooms/quotaGate.js";
import { liveQuotaSource } from "../rooms/subscriptionLogins.js";
import { dispatchToolAllowance } from "../systemActions/scenarioToolAllowance.js";
import { isTerminalRunStatus } from "../runs/orchestrationResults.js";
import { responsibleUserSql } from "../projectWork/responsibility.js";
import { linkTaskEntities } from "../projectWork/taskLinks.js";
import { resolveUserActorId } from "../../db/actorResolver.js";
import {
  assertCompletionForClose,
  recordTaskCreated,
  recordTaskContentChange,
  recordTaskBlockReasonChange,
  markTaskRunStarted,
  recordTaskFlowChange,
  recordTaskResponsibilityChange,
} from "../projectWork/taskWriteEvents.js";
import {
  bounded01,
  boardColumnOut,
  boardOut,
  defaultTaskInstruction,
  taskArtifactOut,
  taskEvaluationOut,
  taskOut,
  taskProposalOut,
  taskRunOutFromList,
} from "./taskRepositoryMappers.js";

// No default time limit: a Task's Runs may work as long as they need unless
// someone sets `max_duration_seconds` (`runs/runTimeLimit.ts`).
const DEFAULT_TASK_LIMITS = {
  maxRuns: 3,
  maxCost: 10,
} as const;
const TASK_STATUSES = new Set<string>(PROTOCOL_TASK_STATUSES);
/**
 * Statuses a new Run may not be dispatched from. `waiting_for_review` is
 * deliberately not here: the Task stopped for a person's decision, and "run
 * it again" is one of the decisions.
 */
const TASK_DISPATCH_REFUSED_STATUSES = new Set(["blocked", "done", "cancelled"]);
/** A Task is never created in a terminal status: Done and Cancelled have their own gates. */
const TASK_CREATE_TERMINAL_STATUSES = new Set(["done", "cancelled"]);

/**
 * A merge's resolution Run is the server's own, started by a merge nobody is
 * attending: not `manual`, which would say a person asked for it.
 */
const MERGE_RESOLUTION_TRIGGER_ORIGIN = "system" as const;

/** The merge a resolution Run belongs to (`createMergeResolutionRun`). */
interface MergeResolutionAdmission {
  mergeId: string;
}
import {
  BOARD_COLUMNS,
  completionOverride,
  BOARD_COLUMN_COLUMNS,
  DEFAULT_COLUMNS,
  TASK_COLUMNS,
  type BoardColumnRow,
  type BoardRow,
  type TaskArtifactRow,
  type TaskEvaluationRow,
  type TaskProposalRow,
  type TaskRow,
  type TaskRunListRow,
} from "./taskRepositoryRows.js";

/** The latest Run pins the Runtime Profile that owns a Task thread's session. */
async function threadRunBinding(
  db: Queryable,
  threadId: string,
): Promise<{ agent_id: string | null; runtime_profile_id: string | null; status: string } | null> {
  const result = await db.query<{
    agent_id: string | null;
    runtime_profile_id: string | null;
    status: string;
  }>(
    `SELECT agent_id, runtime_profile_id, status FROM runs
      WHERE host_task_thread_id = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [threadId],
  );
  return result.rows[0] ?? null;
}

interface TaskRuntimeProfile {
  id: string;
  runtime_key: string;
  execution_host_id: string | null;
  runtime_installation: string | null;
  enabled: boolean;
}

async function requireTaskRuntimeProfile(
  db: Queryable,
  spaceId: string,
  agentId: string,
  runtimeProfileId: string | null,
): Promise<TaskRuntimeProfile> {
  const result = await db.query<TaskRuntimeProfile>(
    `SELECT id, runtime_key, execution_host_id, runtime_installation, enabled
       FROM agent_runtime_profiles
      WHERE space_id = $1 AND agent_id = $2
        AND (($3::varchar IS NULL AND is_default = true) OR id = $3)
      LIMIT 1`,
    [spaceId, agentId, runtimeProfileId],
  );
  const profile = result.rows[0];
  if (!profile) throw new HttpError(404, "Runtime Profile not found for this Agent in this Space");
  if (!profile.enabled) throw new TaskControlError(409, "Runtime Profile is disabled");
  return profile;
}

/**
 * A Task Run may not be attached to a Room conversation's session.
 *
 * A Room is a visibility boundary, and `task_runs` is read through the Task.
 * Letting a dispatch name a Room's `session_id` would put a Room-scoped Run on
 * a Task that anyone with Task access can list — and would write the Run's
 * turn into a conversation the dispatcher may not even be in. Do not write
 * such a row. The Room term on the Task lists is what keeps that from
 * becoming a live leak. Do not drop it.
 */
async function assertNotRoomConversationSession(
  db: Queryable,
  spaceId: string,
  sessionId: string | null,
): Promise<void> {
  if (!sessionId) return;
  const row = await db.query<{ room_id: string | null }>(
    `SELECT room_id FROM sessions WHERE space_id = $1 AND id = $2 LIMIT 1`,
    [spaceId, sessionId],
  );
  if (row.rows[0]?.room_id) {
    throw new TaskControlError(422, "session_id must not name a Room conversation");
  }
}

/** Public placement must carry the core Board revision and audit contract. */
export class TaskStatusRequiresCore extends HttpError {
  constructor() { super(422, "Use task.set_status instead of editing status"); }
}
export class ProjectTaskPlacementRequiresCore extends HttpError {
  constructor() { super(422, "Use task.move_to_column for Project placement or task.place_in_space_board for standalone placement"); }
}

function taskScheduleDate(value: unknown, field: "due_at" | "start_after"): string | null {
  if (value == null) return null;
  const parsed = TaskScheduleDateSchema.safeParse(value);
  if (!parsed.success) throw new TaskControlError(422, `Invalid ${field}: expected an ISO date or timestamp with a timezone`);
  return parsed.data;
}

/**
 * Whether a person reads the Board `alias` (a `boards` row): a Project's Board, or one of a Project's folder, only
 * while they read that Project. A Board in no Project is the Space's own. Its Tasks are judged one by one besides.
 */
function boardReadableSql(alias: string, userExpr: string): string {
  return `(CASE WHEN ${alias}.project_id IS NOT NULL THEN ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userExpr)}
    WHEN ${alias}.project_folder_id IS NOT NULL THEN ${projectFolderReadAccessSql({ spaceExpr: `${alias}.space_id`, projectFolderExpr: `${alias}.project_folder_id`, userExpr })}
    ELSE true END)`;
}

export class PgTaskRepository {
  /**
   * `config` is the server's own: a dispatched Task Run's grants are built against
   * the registry it configures, so the plugin operations the dispatch allowance names
   * are known there. Without it they are absent and never granted.
   */
  constructor(private readonly pool: Queryable, private readonly config?: ServerConfig) {}

  async listBoards(identity: SpaceUserIdentity, filters: { projectFolderId: string | null; projectId: string | null; status: string | null; limit: number; offset: number }) {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = ["space_id = $1", boardReadableSql("boards", "$2")];
    const add = (value: unknown) => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filters.projectFolderId) clauses.push(`project_folder_id = ${add(filters.projectFolderId)}`);
    if (filters.projectId) clauses.push(`project_id = ${add(filters.projectId)}`);
    if (filters.status) clauses.push(`status = ${add(filters.status)}`);
    else clauses.push("deleted_at IS NULL");
    const where = `WHERE ${clauses.join(" AND ")}`;
    const total = await this.pool.query<{ total: string }>(`SELECT count(*)::text AS total FROM boards ${where}`, params);
    const rows = await this.pool.query<BoardRow>(
      `SELECT ${BOARD_COLUMNS} FROM boards ${where}
       ORDER BY COALESCE(sort_order, 2147483647), updated_at DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    return page(rows.rows.map(boardOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async createBoard(identity: SpaceUserIdentity, body: Record<string, unknown>, db: Queryable = this.pool) {
    return withQueryableTransaction(db, async (client) => {
      const now = new Date().toISOString();
      const boardId = randomUUID();
      await client.query(
        `INSERT INTO boards (
           id, space_id, project_folder_id, project_id, name, description, board_type, status,
           default_view, sort_order, metadata_json, created_by_user_id,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::int, $11::jsonb, $12, $13, $13)`,
        [
          boardId,
          identity.spaceId,
          optionalString(body.project_folder_id),
          optionalString(body.project_id),
          requiredString(body.name, "name"),
          optionalString(body.description),
          optionalString(body.board_type) ?? "project_folder",
          optionalString(body.status) ?? "active",
          optionalString(body.default_view),
          numberValue(body.sort_order),
          JSON.stringify(optionalObject(body.metadata_json)),
          identity.userId,
          now,
        ],
      );
      if (body.create_default_columns !== false) {
        for (const column of DEFAULT_COLUMNS) {
          await client.query(
            `INSERT INTO board_columns (
               id, space_id, board_id, name, status_key, position,
               is_done_column, is_default_column, metadata_json, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '{}'::jsonb, $9, $9)`,
            [
              randomUUID(),
              identity.spaceId,
              boardId,
              column.name,
              column.status_key,
              column.position,
              column.isDone,
              column.isDefault,
              now,
            ],
          );
        }
      }
      return (await this.getBoardFrom(client, identity, boardId))!;
    });
  }

  async getBoard(identity: SpaceUserIdentity, boardId: string) {
    // One snapshot: a Board moved to another Project meanwhile is answered whole as it was judged, or not at all.
    return withReadSnapshot(this.pool, async (db) => {
      const readable = await db.query(
        `SELECT 1 FROM boards WHERE space_id = $1 AND id = $2 AND ${boardReadableSql("boards", "$3")}`,
        [identity.spaceId, boardId, identity.userId],
      );
      return readable.rows[0] ? this.getBoardFrom(db, identity, boardId) : null;
    });
  }

  async updateBoard(identity: SpaceUserIdentity, boardId: string, body: Record<string, unknown>, db: Queryable = this.pool) {
    await withQueryableTransaction(db, async (client) => {
      const board = await this.getBoardFrom(client, identity, boardId);
      if (!board) throw new HttpError(404, "Board not found");
      // The same gate as a Task: changing, deleting or moving a Project's Board
      // takes write access to the Project it is in and to the one it moves to.
      const targetProjectId = Object.hasOwn(body, "project_id")
        ? optionalString(body.project_id)
        : board.project_id ?? null;
      for (const projectId of [...new Set([board.project_id ?? null, targetProjectId])].sort()) {
        if (!projectId) continue;
        await lockActiveProjectForMutation(client, identity.spaceId, projectId);
        await assertProjectWriterForMutation(client, identity.spaceId, projectId, identity.userId);
      }
      await this.writeBoardUpdate(client, identity, boardId, body);
    });
    return (await this.getBoardFrom(db, identity, boardId))!;
  }

  private async writeBoardUpdate(client: Queryable, identity: SpaceUserIdentity, boardId: string, body: Record<string, unknown>) {
    const now = new Date().toISOString();
    await client.query(
      `UPDATE boards SET
         name = COALESCE($3, name),
         description = CASE WHEN $4::boolean THEN $5 ELSE description END,
         project_folder_id = CASE WHEN $6::boolean THEN $7 ELSE project_folder_id END,
         project_id = CASE WHEN $8::boolean THEN $9 ELSE project_id END,
         board_type = COALESCE($10, board_type),
         status = COALESCE($11, status),
         default_view = CASE WHEN $12::boolean THEN $13 ELSE default_view END,
         sort_order = CASE WHEN $14::boolean THEN $15::int ELSE sort_order END,
         metadata_json = CASE WHEN $16::boolean THEN $17::jsonb ELSE metadata_json END,
         deleted_at = CASE WHEN $18::boolean THEN $19::timestamptz ELSE deleted_at END,
         updated_at = $20
       WHERE space_id = $1 AND id = $2`,
      [
        identity.spaceId,
        boardId,
        optionalString(body.name),
        Object.hasOwn(body, "description"),
        optionalString(body.description),
        Object.hasOwn(body, "project_folder_id"),
        optionalString(body.project_folder_id),
        Object.hasOwn(body, "project_id"),
        optionalString(body.project_id),
        optionalString(body.board_type),
        optionalString(body.status),
        Object.hasOwn(body, "default_view"),
        optionalString(body.default_view),
        Object.hasOwn(body, "sort_order"),
        numberValue(body.sort_order),
        Object.hasOwn(body, "metadata_json"),
        JSON.stringify(optionalObject(body.metadata_json)),
        Object.hasOwn(body, "deleted_at"),
        toDbDate(body.deleted_at),
        now,
      ],
    );
  }

  async listBoardTasks(identity: SpaceUserIdentity, boardId: string, limit: number, offset: number) {
    if (!(await this.getBoard(identity, boardId))) throw new HttpError(404, "Board not found");
    return this.listTasks(identity, { boardId, projectFolderId: null, projectId: null, status: null, assignedToMe: false, q: null, limit, offset });
  }

  async listTasks(identity: SpaceUserIdentity, filters: {
    boardId: string | null;
    projectFolderId: string | null;
    projectId: string | null;
    status: string | null;
    priority?: string | null;
    riskLevel?: string | null;
    taskType?: string | null;
    assignedToMe: boolean;
    q: string | null;
    limit: number;
    offset: number;
  }) {
    const built = buildTaskWhere(identity, filters);
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM tasks t
         LEFT JOIN projects fp ON fp.id = t.project_id AND fp.space_id = t.space_id ${built.where}`,
      built.params,
    );
    const rows = await this.pool.query<TaskRow>(
      // Qualified because of the `projects` join: the two tables share `id`,
      // `status`, `description`, `owner_user_id` and the timestamps, and a bare
      // column list is an ambiguous-reference error rather than a wrong answer.
      `SELECT t.${TASK_COLUMNS.trim().replace(/,\s*/g, ", t.")} FROM tasks t
         LEFT JOIN projects fp ON fp.id = t.project_id AND fp.space_id = t.space_id ${built.where}
       ORDER BY t.updated_at DESC, t.id DESC
       LIMIT $${built.params.length + 1} OFFSET $${built.params.length + 2}`,
      [...built.params, filters.limit, filters.offset],
    );
    return page(rows.rows.map(taskOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async listMyTasks(
    identity: SpaceUserIdentity,
    /** `spaces`: only these Spaces' Tasks (a model page's scan, `PersonReadInput.spaces`); the browser's list names none. */
    filters: { status: string | null; limit: number; offset: number; spaces?: readonly string[] },
  ) {
    const params: unknown[] = [identity.userId];
    const clauses = [
      "sm.user_id = $1",
      "sm.status = 'active'",
      "t.deleted_at IS NULL",
      contentReadSql("task", "t", "$1"),
      // Responsible-is-me, not "touched by me". A Task an Agent has claimed is
      // the Agent's, even where a person is assigned or created it. The filter
      // is the responsible user. Do not OR in assignee and creator: that
      // disagrees with what the Board and Needs You show.
      `${responsibleUserSql("t", "mp")} = $1`,
    ];
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`t.status = $${params.length}`);
    }
    if (filters.spaces) {
      params.push([...filters.spaces]);
      clauses.push(`t.space_id = ANY($${params.length}::varchar[])`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM tasks t
         JOIN space_memberships sm ON sm.space_id = t.space_id
         LEFT JOIN projects mp ON mp.id = t.project_id AND mp.space_id = t.space_id ${where}`,
      params,
    );
    const rows = await this.pool.query<TaskRow>(
      `SELECT t.${TASK_COLUMNS.trim().replace(/,\s*/g, ", t.")}
         FROM tasks t
         JOIN space_memberships sm ON sm.space_id = t.space_id
         LEFT JOIN projects mp ON mp.id = t.project_id AND mp.space_id = t.space_id
        ${where}
        ORDER BY t.updated_at DESC, t.id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    return page(rows.rows.map(taskOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async createTask(
    identity: SpaceUserIdentity,
    body: Record<string, unknown>,
    db?: Queryable,
    attributedActorId?: string,
    /** `followUpTask.ts` only: its Folder may be any status (see `TaskWriteRequest.folderAnyStatus`). */
    options: { folderAnyStatus?: boolean } = {},
  ): Promise<ReturnType<typeof taskOut>> {
    if (!db) {
      return withQueryableTransaction(this.pool, (client) => this.createTask(identity, body, client, attributedActorId, options));
    }

    const now = new Date().toISOString();
    const visibility = optionalString(body.visibility) ?? "private";
    if (!isContentVisibility(visibility)) throw new TaskControlError(422, "Invalid visibility");
    const taskRole = optionalString(body.task_role) ?? "source";
    if (taskRole !== "source" && taskRole !== "subtask") throw new TaskControlError(422, "task_role must be 'source' or 'subtask'");
    const parentTaskId = optionalString(body.parent_task_id);
    if (taskRole === "source" && parentTaskId) throw new TaskControlError(422, "Source tasks cannot have a parent task");
    // Every entry (API, agent tool, batch) lands here: an archived Project
    // takes no new work, and the row lock serializes this with archiving.
    const projectId = optionalString(body.project_id);
    // The Project (archive fence), Folder, assignees, Agents, Board and parent
    // under the shared Task write closure; entries check writer authority.
    await lockTaskWriteClosure(db, identity, { projectId, body, writerAuthority: false, folderAnyStatus: options.folderAnyStatus });
    if(body.board_column){
      const column=await selectBoardColumn(db,identity.spaceId,projectId,body.board_column);
      body={...body,status:column.status_key,board_id:column.board_id,column_id:column.board_id?column.key:null};
    }
    body = await taskColumnPlacement(db, identity.spaceId, projectId, body);
    // Checked on the final, placed status, for every entry (person, Agent tool, batch,
    // inquiry link, internal producers): a column — raw `column_id` or `board_column` —
    // never makes a Task born Done or Cancelled past the completion and cancel gates.
    const placedStatus = taskStatus(body.status) ?? "inbox";
    if (TASK_CREATE_TERMINAL_STATUSES.has(placedStatus)) {
      throw new TaskControlError(422, "Create the Task before completing or cancelling it");
    }
    // The parent is readable and share-held by the closure above.
    if (taskRole === "subtask" && !parentTaskId) throw new TaskControlError(422, "Subtasks require a parent task");
    const dueDate = taskScheduleDate(body.due_at, "due_at");
    const result = await db.query<TaskRow>(
      `INSERT INTO tasks (
         id, space_id, project_folder_id, project_id, board_id, column_id, parent_task_id,
         task_role, title, description, task_type, status, priority, risk_level, visibility,
         owner_user_id, created_by_user_id, assigned_user_id, assigned_agent_id,
         source_activity_id, source_run_id, source_proposal_id, source_artifact_id,
         acceptance_criteria_json, definition_of_done, required_outputs_json,
         due_at, start_after, max_runs, max_cost, max_duration_seconds,
         policy_json, metadata_json, tags, created_at, updated_at, due_date_only
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12, $13, $14, $15,
         $16, $16, $17, $18,
         $19, $20, $21, $22,
         $23::jsonb, $24, $25::jsonb,
         $26::timestamptz, $27::timestamptz, $28::int, $29::float, $30::int,
         $31::jsonb, $32::jsonb, $33::jsonb, $34, $34, $35
       ) RETURNING ${TASK_COLUMNS}`,
      [
        randomUUID(),
        identity.spaceId,
        optionalString(body.project_folder_id),
        projectId,
        optionalString(body.board_id),
        optionalString(body.column_id),
        parentTaskId,
        taskRole,
        requiredString(body.title, "title"),
        optionalString(body.description),
        optionalString(body.task_type) ?? "general",
        placedStatus,
        optionalString(body.priority) ?? "normal",
        optionalString(body.risk_level) ?? "low",
        visibility,
        identity.userId,
        optionalString(body.assigned_user_id),
        optionalString(body.assigned_agent_id),
        optionalString(body.source_activity_id),
        optionalString(body.source_run_id),
        optionalString(body.source_proposal_id),
        optionalString(body.source_artifact_id),
        JSON.stringify(optionalObject(body.acceptance_criteria_json)),
        optionalString(body.definition_of_done),
        JSON.stringify(Array.isArray(body.required_outputs_json) ? body.required_outputs_json : null),
        toDbDate(dueDate),
        toDbDate(taskScheduleDate(body.start_after, "start_after")),
        defaultNumber(body.max_runs, DEFAULT_TASK_LIMITS.maxRuns),
        defaultNumber(body.max_cost, DEFAULT_TASK_LIMITS.maxCost),
        numberValue(body.max_duration_seconds),
        JSON.stringify(optionalObject(body.policy_json)),
        JSON.stringify(optionalObject(body.metadata_json)),
        JSON.stringify(Array.isArray(body.tags) ? body.tags : null),
        now,
        dueDate?.length === 10,
      ],
    );
    const created = result.rows[0]!;
    // The event and the row it describes commit together. `db` defaults to the
    // pool, so the public create path would otherwise autocommit the Task and
    // then append separately — leaving a Task on the Board with nothing in the
    // stream if the append failed, and no replay path to notice.
    await recordTaskCreated(
      db,
      {
        spaceId: identity.spaceId,
        userId: identity.userId,
        taskId: created.id,
        projectId: created.project_id,
        ...(attributedActorId ? { actorId: attributedActorId } : {}),
        ...(created.source_run_id ? { runId: created.source_run_id } : {}),
      },
      { title: created.title, status: created.status },
    );
    if(Array.isArray(body.links)&&body.links.length){
      await linkTaskEntities(db,{spaceId:identity.spaceId,actorId:attributedActorId??await resolveUserActorId(db,identity.spaceId,identity.userId),instructedByUserId:identity.userId,runId:created.source_run_id},created.id,body.links as {entity_type:string;entity_id:string;role:string}[]);
    }
    return taskOut(created);
  }

  /**
   * The Task as this reader may see it, or null, through the same read gate
   * as `getTask`, without recording a detail read: for a caller that only
   * needs to point at a Task it may already reach (inside its transaction).
   */
  async findReadableTask(identity: SpaceUserIdentity, taskId: string, db: Queryable = this.pool) {
    const row = await getVisibleTaskRow(db, identity, taskId);
    return row ? taskOut(row) : null;
  }

  async getTask(identity: SpaceUserIdentity, taskId: string) {
    const row = await getVisibleTaskRow(this.pool, identity, taskId);
    if (!row) return null;
    await recordDetailRead(this.pool, {
      spaceId: identity.spaceId,
      viewerUserId: identity.userId,
      resourceType: "task",
      resourceId: taskId,
    });
    return taskOut(row);
  }

  async updateTaskFromPublicPatch(identity: SpaceUserIdentity, taskId: string, body: Record<string, unknown>) {
    return this.updateTask(identity, taskId, body, undefined, undefined, {publicPatch:true});
  }

  async updateTask(identity: SpaceUserIdentity, taskId: string, body: Record<string, unknown>, agentContext?: { actorId: string; runId: string; projectId: string; reason?: string }, db?: Queryable, options: {publicPatch?:boolean} = {}) {
    const now = new Date().toISOString();
    if (Object.hasOwn(body, "deleted_at")) throw new TaskControlError(422, "Use the Task delete action instead of editing deleted_at");
    const write = async (client: Queryable) => {
      const dueDate = taskScheduleDate(body.due_at, "due_at");
      // Discover scope first, then lock Projects before the Task, matching
      // problem association and Task Run admission. Re-read under the Task
      // lock before evaluating completion; a scope move requires a retry.
      const observedTask = await getVisibleTaskRow(client, identity, taskId, { full: true });
      if (!observedTask) throw new HttpError(404, "Task not found");
      if (agentContext && observedTask.project_id !== agentContext.projectId) {
        throw new TaskControlError(422, "A Task can only be changed in this Run's Project");
      }

      // Reading a Task is not licence to change it. A Project `viewer` can see
      // every shared Task. Do not treat a viewer as a writer. They could drag one to Done, move its
      // Loop stage, or reassign it. The Project the Task is *moving to* is
      // gated too, or a viewer there could pull work into a Project they
      // cannot write. An archived Project is frozen for writers as well:
      // closing a Task there would queue a merge on the host.
      const targetProjectId = Object.hasOwn(body, "project_id")
        ? optionalString(body.project_id)
        : observedTask.project_id;
      // Every entry's references — Projects (written and read-through),
      // Folder (named, or kept across a Project move), assignees, Agents,
      // Board, parent ancestry — are discovered and locked in the shared
      // order before the Task itself; a public PATCH never places.
      const closureBody = options.publicPatch ? { ...body, board_id: undefined, column_id: undefined } : body;
      await lockTaskWriteClosure(client, identity, { taskId, body: closureBody, writerAuthority: true });
      const currentTask=await getVisibleTaskRow(client,identity,taskId,{lock:true,full:true});
      if(!currentTask)throw new HttpError(404,"Task not found");
      if(currentTask.project_id!==observedTask.project_id)throw new TaskControlError(409,"Task Project changed; reload before editing");
      // Checked against the locked row and destination, including concurrent reparenting.
      // Internal configure/core writers retain the explicit transaction port.
      if(options.publicPatch && Object.hasOwn(body,'status'))throw new TaskStatusRequiresCore();
      if(options.publicPatch && (Object.hasOwn(body,'board_id') || Object.hasOwn(body,'column_id'))) throw new ProjectTaskPlacementRequiresCore();
      if(targetProjectId!==currentTask.project_id){
        const invalid=await client.query(`SELECT l.id FROM task_entity_links l JOIN inquiry_threads q ON q.object_id=l.entity_id AND q.space_id=l.space_id WHERE l.space_id=$1 AND l.task_id=$2 AND l.entity_type='inquiry_thread' AND q.project_id IS DISTINCT FROM $3::varchar LIMIT 1`,[identity.spaceId,taskId,targetProjectId]);
        if(invalid.rowCount)throw new TaskControlError(409,"A Task linked to problems in this Project cannot move to another Project");
      }
      // Self-parent, loops, and a live readable parent are the closure's.
      if (Object.hasOwn(body, "parent_task_id") && currentTask.task_role === "source" && optionalString(body.parent_task_id)) {
        throw new TaskControlError(422, "Source tasks cannot have a parent task");
      }
      body = await taskColumnPlacement(client, identity.spaceId, targetProjectId, body);
      const requestedStatus = taskStatus(body.status);
      const flowChanged = requestedStatus !== null && requestedStatus !== currentTask.status;
      const nextStatus=requestedStatus??currentTask.status;
      const writesBlockReason=Object.hasOwn(body,'blocked_reason') || requestedStatus!==null;
      const blockReason=nextStatus==='blocked'?(Object.hasOwn(body,'blocked_reason')?optionalString(body.blocked_reason):currentTask.blocked_reason):null;
      // The Project the Task ends up in, so a move between Projects records the
      // change in that Project's stream rather than the one it left.
      const effectiveProjectId = targetProjectId;
      const eventContext = {
        spaceId: identity.spaceId,
        userId: identity.userId,
        taskId,
        projectId: effectiveProjectId,
        ...(agentContext ? { actorId: agentContext.actorId, runId: agentContext.runId, reason: agentContext.reason } : {}),
      };
      const responsibilityFields = [
        "assigned_user_id", "assigned_agent_id", "claimed_by_user_id", "claimed_by_agent_id",
      ] as const;
      const responsibilityChange = responsibilityFields
        .filter((field) => Object.hasOwn(body, field)
          && optionalString(body[field]) !== (currentTask[field] ?? null))
        .map((field) => [field, optionalString(body[field])] as const);
      // Gate before the write, so a refused close leaves no trace.
      const overridden = flowChanged && requestedStatus === "done"
        ? (await assertCompletionForClose(
          client,
          eventContext,
          // The declaration as stored, never as edited in this same request:
          // clearing `required_outputs_json` while closing would otherwise pass
          // the gate and record `requirements_met` for a Task that met nothing.
          currentTask.required_outputs_json,
          completionOverride(body.override_completion),
        )).overridden
        : [];
      await client.query(
      `UPDATE tasks SET
         title = COALESCE($3, title),
         description = CASE WHEN $4::boolean THEN $5 ELSE description END,
         project_folder_id = CASE WHEN $6::boolean THEN $7 ELSE project_folder_id END,
         project_id = CASE WHEN $8::boolean THEN $9 ELSE project_id END,
         board_id = CASE WHEN $10::boolean THEN $11 ELSE board_id END,
         column_id = CASE WHEN $12::boolean THEN $13 ELSE column_id END,
         parent_task_id = CASE WHEN $14::boolean THEN $15 ELSE parent_task_id END,
         task_type = COALESCE($16, task_type),
         status = COALESCE($17, status),
         priority = COALESCE($18, priority),
         risk_level = COALESCE($19, risk_level),
         assigned_user_id = CASE WHEN $20::boolean THEN $21 ELSE assigned_user_id END,
         assigned_agent_id = CASE WHEN $22::boolean THEN $23 ELSE assigned_agent_id END,
         claimed_by_user_id = CASE WHEN $24::boolean THEN $25 ELSE claimed_by_user_id END,
         claimed_by_agent_id = CASE WHEN $26::boolean THEN $27 ELSE claimed_by_agent_id END,
         completed_at = CASE WHEN $28::boolean THEN $29::timestamptz
                             WHEN $63::boolean THEN COALESCE(completed_at, $62::timestamptz)
                             ELSE completed_at END,
         cancelled_at = CASE WHEN $30::boolean THEN $31::timestamptz ELSE cancelled_at END,
         blocked_reason = CASE WHEN $32::boolean THEN $33 ELSE blocked_reason END,
         acceptance_criteria_json = CASE WHEN $34::boolean THEN $35::jsonb ELSE acceptance_criteria_json END,
         definition_of_done = CASE WHEN $36::boolean THEN $37 ELSE definition_of_done END,
         required_outputs_json = CASE WHEN $38::boolean THEN $39::jsonb ELSE required_outputs_json END,
         due_at = CASE WHEN $40::boolean THEN $41::timestamptz ELSE due_at END,
         start_after = CASE WHEN $42::boolean THEN $43::timestamptz ELSE start_after END,
         estimated_effort = CASE WHEN $44::boolean THEN $45 ELSE estimated_effort END,
         actual_effort = CASE WHEN $46::boolean THEN $47 ELSE actual_effort END,
         max_runs = CASE WHEN $48::boolean THEN $49::int ELSE max_runs END,
         max_cost = CASE WHEN $50::boolean THEN $51::float ELSE max_cost END,
         max_duration_seconds = CASE WHEN $52::boolean THEN $53::int ELSE max_duration_seconds END,
         policy_json = CASE WHEN $54::boolean THEN $55::jsonb ELSE policy_json END,
         metadata_json = CASE WHEN $56::boolean THEN $57::jsonb ELSE metadata_json END,
         tags = CASE WHEN $58::boolean THEN $59::jsonb ELSE tags END,
         deleted_at = CASE WHEN $60::boolean THEN $61::timestamptz ELSE deleted_at END,
         due_date_only = CASE WHEN $40::boolean THEN $64::boolean ELSE due_date_only END,
         updated_at = $62
       WHERE space_id = $1 AND id = $2`,
      [
        identity.spaceId,
        taskId,
        optionalString(body.title),
        Object.hasOwn(body, "description"),
        optionalString(body.description),
        Object.hasOwn(body, "project_folder_id"),
        optionalString(body.project_folder_id),
        Object.hasOwn(body, "project_id"),
        optionalString(body.project_id),
        Object.hasOwn(body, "board_id"),
        optionalString(body.board_id),
        Object.hasOwn(body, "column_id"),
        optionalString(body.column_id),
        Object.hasOwn(body, "parent_task_id"),
        optionalString(body.parent_task_id),
        optionalString(body.task_type),
        requestedStatus,
        optionalString(body.priority),
        optionalString(body.risk_level),
        Object.hasOwn(body, "assigned_user_id"),
        optionalString(body.assigned_user_id),
        Object.hasOwn(body, "assigned_agent_id"),
        optionalString(body.assigned_agent_id),
        Object.hasOwn(body, "claimed_by_user_id"),
        optionalString(body.claimed_by_user_id),
        Object.hasOwn(body, "claimed_by_agent_id"),
        optionalString(body.claimed_by_agent_id),
        flowChanged&&currentTask.status==="done"||Object.hasOwn(body,"completed_at"),
        flowChanged&&currentTask.status==="done"?null:toDbDate(body.completed_at),
        flowChanged&&(requestedStatus==="cancelled"||currentTask.status==="cancelled")||Object.hasOwn(body,"cancelled_at"),
        flowChanged?(requestedStatus==="cancelled"?now:currentTask.status==="cancelled"?null:toDbDate(body.cancelled_at)):toDbDate(body.cancelled_at),
        writesBlockReason,
        blockReason,
        Object.hasOwn(body, "acceptance_criteria_json"),
        JSON.stringify(optionalObject(body.acceptance_criteria_json)),
        Object.hasOwn(body, "definition_of_done"),
        optionalString(body.definition_of_done),
        Object.hasOwn(body, "required_outputs_json"),
        JSON.stringify(Array.isArray(body.required_outputs_json) ? body.required_outputs_json : null),
        Object.hasOwn(body, "due_at"),
        toDbDate(dueDate),
        Object.hasOwn(body, "start_after"),
        toDbDate(taskScheduleDate(body.start_after, "start_after")),
        Object.hasOwn(body, "estimated_effort"),
        optionalString(body.estimated_effort),
        Object.hasOwn(body, "actual_effort"),
        optionalString(body.actual_effort),
        Object.hasOwn(body, "max_runs"),
        numberValue(body.max_runs),
        Object.hasOwn(body, "max_cost"),
        numberValue(body.max_cost),
        Object.hasOwn(body, "max_duration_seconds"),
        numberValue(body.max_duration_seconds),
        Object.hasOwn(body, "policy_json"),
        JSON.stringify(optionalObject(body.policy_json)),
        Object.hasOwn(body, "metadata_json"),
        JSON.stringify(optionalObject(body.metadata_json)),
        Object.hasOwn(body, "tags"),
        JSON.stringify(Array.isArray(body.tags) ? body.tags : null),
        Object.hasOwn(body, "deleted_at"),
        toDbDate(body.deleted_at),
        now,
        flowChanged && requestedStatus === "done",
        dueDate?.length === 10,
        ],
      );
      await recordTaskContentChange(client,eventContext,
        ['title','description'].filter(field=>Object.hasOwn(body,field) && (field!=='title' || optionalString(body[field])!==null) && optionalString(body[field])!==currentTask[field as 'title'|'description']));
      if (flowChanged) {
        await recordTaskFlowChange(client, eventContext, {
          fromStatus: currentTask.status,
          toStatus: requestedStatus!,
          overridden,
          // The row as it was before this write. Two writers that both read
          // it produce one event; a later, separate move of the same Task
          // reads a newer row and produces its own.
          basedOn: dateIso(currentTask.updated_at) ?? String(currentTask.updated_at),
        });
      }
      if(!flowChanged && writesBlockReason && blockReason!==currentTask.blocked_reason){
        await recordTaskBlockReasonChange(client,eventContext,{reason:blockReason,basedOn:dateIso(currentTask.updated_at)??String(currentTask.updated_at)});
      }
      // A Task that ends without being done leaves no branch behind on the
      // Locations its Runs worked on (ADR 0016 §11); a done one keeps its
      // branch for the merge.
      const ended = (flowChanged && requestedStatus === "cancelled")
        || (Object.hasOwn(body, "deleted_at") && toDbDate(body.deleted_at) !== null);
      if (ended) await enqueueTaskBranchDeletes(client, { spaceId: identity.spaceId, userId: identity.userId, taskId });
      // Leaving `done` takes back its merges: each gives back what it holds
      // on the host, so the worktree is the Task's again.
      if (ended || (flowChanged && currentTask.status === "done")) {
        await withdrawTaskMerges(client, { spaceId: identity.spaceId, taskId });
      }
      if (flowChanged && requestedStatus === "done") {
        await enqueueTaskMerges(client, {
          spaceId: identity.spaceId,
          taskId,
          basis: `user:${dateIso(currentTask.updated_at) ?? String(currentTask.updated_at)}`,
          requestedByUserId: identity.userId,
        });
      }
      if (Array.isArray(body.links) && body.links.length > 0) {
        await linkTaskEntities(
          client,
          {
            spaceId: identity.spaceId,
            actorId: agentContext?.actorId??await resolveUserActorId(client, identity.spaceId, identity.userId),
            instructedByUserId: identity.userId,runId:agentContext?.runId,reason:agentContext?.reason,
          },
          taskId,
          body.links as { entity_type: string; entity_id: string; role: string }[],
        );
      }
      if (responsibilityChange.length > 0) {
        await recordTaskResponsibilityChange(client, eventContext, {
          via: "user",
          changes: Object.fromEntries(responsibilityChange),
        });
      }
    };
    if (db) {
      await write(db);
      return taskOut((await getVisibleTaskRow(db, identity, taskId))!);
    }
    await withQueryableTransaction(this.pool, write);
    return (await this.getTask(identity, taskId))!;
  }

  async createTaskRun(identity: SpaceUserIdentity, taskId: string, body: Record<string, unknown>, db?: Queryable) {
    const admission = await this.createTaskRunAdmission(identity, taskId, body, db);
    return this.finishTaskRunAdmission(admission);
  }

  private async createTaskRunAdmission(
    identity: SpaceUserIdentity,
    taskId: string,
    body: Record<string, unknown>,
    transactionClient?: Queryable,
    /** Set only by `createMergeResolutionRun`, never from a request body. */
    merge?: MergeResolutionAdmission,
  ) {
    assertPersonStartedRunRequest(body);
    for (const key of ["runtime_key", "installation", "model_provider_id", "model", "reasoning_effort"]) {
      if (Object.hasOwn(body, key)) {
        throw new TaskControlError(422, `${key} is owned by the selected Runtime Profile`);
      }
    }
    const execute = async (client: Queryable) => {
      const task = await getVisibleTaskRow(client, identity, taskId);
      if (!task) throw new HttpError(404, "Task not found");
      if (task.project_id) {
        // Every Task-owned Run, regardless of whether its adapter is server
        // or remote, is a Project mutation. Recheck the writer after the
        // request-level read gate and hold the Project lock through admission.
        await lockActiveProjectForMutation(client, identity.spaceId, task.project_id);
        await assertProjectWriterForMutation(client, identity.spaceId, task.project_id, identity.userId);
      }
      // Serialize admissions for this task. The max_runs check and the
      // task_runs insert must observe one state, otherwise two concurrent
      // requests can both pass the preflight check.
      const lockedTask = await client.query<{ max_runs: number | null; status: string;project_id:string|null }>(
        `SELECT max_runs, status,project_id FROM tasks WHERE space_id = $1 AND id = $2 FOR UPDATE`,
        [identity.spaceId, taskId],
      );
      const currentTask = lockedTask.rows[0];
      if (!currentTask) throw new HttpError(404, "Task not found");
      if(currentTask.project_id!==task.project_id)throw new TaskControlError(409,"Task Project changed; reload before starting a Run");
      if (body.mode === "dry_run") throw new TaskControlError(422, "Task execution does not support dry runs");
      // A merge's resolution Run works on a done Task: that is the only Task
      // with a merge.
      if (TASK_DISPATCH_REFUSED_STATUSES.has(currentTask.status) && !(merge && currentTask.status === "done")) {
        throw new TaskControlError(409, `Task is ${currentTask.status} and cannot be dispatched`);
      }
      await assertNotRoomConversationSession(client, identity.spaceId, optionalString(body.session_id));
      const maxRuns = currentTask.max_runs;
      const taskPolicy = objectValue(task.policy_json);
      const budgetSources: RunBudgetSource[] = [
        {
          source: { kind: "task", id: task.id },
          precedence: numberValue(taskPolicy.budget_precedence),
          max_runs: maxRuns,
          max_attempts: positiveIntegerOrNull(taskPolicy.max_attempts),
          max_cost: typeof task.max_cost === "number" ? task.max_cost : null,
          max_duration_seconds: typeof task.max_duration_seconds === "number" ? task.max_duration_seconds : null,
        },
        ...budgetSourcesFromPolicy(taskPolicy.budget_sources),
      ];
      // Resolve and enforce every effective inherited source before creating
      // either the Run or its task_runs link. Dispatch must never be the first
      // place that discovers an Automation/Workflow cap.
      await assertBudgetSourcesAvailable(client, identity.spaceId, budgetSources);

      const locations = new PgWorkspaceLocationRepository(client);
      const namedLocationId = optionalString(body.workspace_location_id);
      const activeLocation = !namedLocationId && task.project_folder_id
        ? await locations.getActive(task.project_folder_id)
        : null;
      const target = namedLocationId
        ? await locations.resolveDispatchTarget(namedLocationId)
        : activeLocation
          ? await locations.resolveDispatchTarget(activeLocation.id)
          : null;
      if (namedLocationId && !target) throw new HttpError(404, "Workspace Location not found");
      if (task.project_folder_id && !target) {
        throw new TaskControlError(409, "Task Project Folder has no active Workspace Location");
      }
      if (target && (target.space_id !== identity.spaceId || target.project_folder_id !== task.project_folder_id || target.project_id !== task.project_id)) {
        throw new TaskControlError(409, "Workspace Location does not belong to this Task's Project Folder");
      }
      const agentId = optionalString(body.agent_id) ?? task.assigned_agent_id;
      if (!agentId) throw new TaskControlError(422, "agent_id is required when task has no assigned_agent_id");
      await assertRunnableAgent(client, identity.spaceId, agentId);
      if (target?.execution_host_kind === "remote") {
        return await this.prepareRemoteTaskRun(client, identity, task, target, agentId, body, {
          maxRuns,
          taskPolicy,
        }, merge);
      }
      if (target && !target.execution_ready) {
        throw new TaskControlError(409, "Workspace Location is not execution-ready");
      }
      const runtimeProfile = await requireTaskRuntimeProfile(
        client,
        identity.spaceId,
        agentId,
        optionalString(body.runtime_profile_id),
      );
      if (target && runtimeProfile.execution_host_id !== target.host_id) {
        throw new TaskControlError(409, "Task Workspace Location does not match the selected Runtime Profile Host");
      }
      // A built-in Host Location: the same dispatch allowance a paired Host's
      // Task Run carries (`prepareRemoteTaskRun`). Without it the Run has no
      // grants, so no work surface, and cannot report or declare its output.
      // Without a Location only an explicit browser Task grant can add tools.
      const allowance = target ? [...dispatchToolAllowance()] : [];
      const browser = !merge && !optionalString(body.session_id) && !optionalString(body.parent_run_id)
        ? await taskBrowserDispatch(client, identity.userId, agentId, task)
        : undefined;
      if (browser) allowance.push(...browser.tools);
      const run = await new PgRunRepository(client, this.config).createQueuedRun({
        execution_kind: "agent",
        agent_id: agentId,
        space_id: identity.spaceId,
        user_id: identity.userId,
        mode: "live",
        run_type: "agent",
        trigger_origin: PERSON_STARTED_TRIGGER_ORIGIN,
        // Never from a body: only `createMergeResolutionRun` passes `merge`.
        ...(merge ? { trigger_origin: MERGE_RESOLUTION_TRIGGER_ORIGIN } : {}),
        runtime_profile_id: runtimeProfile.id,
        runtime_profile_selection_source: optionalString(body.runtime_profile_id) ? "explicit" : "default",
        session_id: optionalString(body.session_id),
        visibility: browser?.privateRun ? "private" : undefined,
        project_folder_id: task.project_folder_id,
        workspace_location_id: target?.location_id ?? null,
        trust_mode: target ? "sandboxed" : null,
        ...(allowance.length ? { scenario_tool_allowance: [...allowance], capabilities_json: [...allowance] } : {}),
        project_id: task.project_id,
        prompt: optionalString(body.prompt),
        instruction: optionalString(body.instruction) ?? defaultTaskInstruction(task),
        scheduled_at: toDbDate(body.scheduled_at),
        parent_run_id: optionalString(body.parent_run_id),
        contract_snapshot: {
          source: { kind: "task", id: task.id },
          project_id: task.project_id,
          project_folder_id: task.project_folder_id,
          acceptance_criteria_json: task.acceptance_criteria_json,
          definition_of_done: task.definition_of_done,
          required_outputs_json: task.required_outputs_json,
          risk_level: task.risk_level,
          max_runs: maxRuns,
          max_attempts: positiveIntegerOrNull(body.max_attempts) ?? positiveIntegerOrNull(taskPolicy.max_attempts),
          max_cost: task.max_cost,
          max_duration_seconds: task.max_duration_seconds,
          budget_precedence: numberValue(taskPolicy.budget_precedence),
          budget_sources: budgetSourcesFromPolicy(taskPolicy.budget_sources),
          route_hints_json: contractRouteHints(task.policy_json),
          ...(merge ? { task_merge_id: merge.mergeId } : {}),
        },
      });
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (task_id, run_id) DO NOTHING`,
        [randomUUID(), identity.spaceId, taskId, run.id, optionalString(body.role) ?? "primary", now],
      );
      await this.enqueueTaskRunJob(client, identity, run, merge);
      if (body.set_task_in_progress !== false) {
        await markTaskRunStarted(client,{spaceId:identity.spaceId,userId:identity.userId,taskId,runId:run.id,at:now});
      }
      return {
        kind: "server" as const,
        run: runToOut(runViewFor(run, identity.userId), null, {
          executes_remotely: (await resolveRunRemoteness(client, [run])).has(run.id),
        }),
      };
    };
    return transactionClient ? execute(transactionClient) : withQueryableTransaction(this.pool, execute);
  }

  /**
   * A merge's conflict-resolution Run (ADR 0016 §11): the Task's
   * Agent, on the Task's Location and runtime profile, resuming the Task's
   * host thread, working in the Task worktree as the merge left it. It is
   * Agent-triggered — nobody is in the turn — so it goes through the same
   * admission as any Task Run (the requester's Project write access, the
   * host's owner, the Task's budget) and then the subscription quota gate,
   * rather than straight onto the queue.
   */
  async createMergeResolutionRun(
    identity: SpaceUserIdentity,
    taskId: string,
    input: {
      mergeId: string;
      workspaceLocationId: string;
      agentId: string;
      runtimeProfileId: string | null;
      threadId: string | null;
      prompt: string;
    },
    client: Queryable,
  ): Promise<string> {
    const admission = await this.createTaskRunAdmission(identity, taskId, {
      workspace_location_id: input.workspaceLocationId,
      agent_id: input.agentId,
      ...(input.runtimeProfileId ? { runtime_profile_id: input.runtimeProfileId } : {}),
      ...(input.threadId ? { thread_id: input.threadId } : {}),
      prompt: input.prompt,
      role: "merge",
      set_task_in_progress: false,
    }, client, { mergeId: input.mergeId });
    return String(admission.run.id);
  }

  /** A person's Task Run is queued; a merge's resolution Run passes the quota gate first. */
  private async enqueueTaskRunJob(
    client: Queryable,
    identity: SpaceUserIdentity,
    run: { id: string; agent_id: string | null; project_folder_id: string | null; scheduled_at?: string | null },
    merge?: MergeResolutionAdmission,
  ): Promise<void> {
    const job = {
      user_id: identity.userId,
      agent_id: run.agent_id,
      project_folder_id: run.project_folder_id,
      payload: { run_id: run.id },
      ...(run.scheduled_at ? { scheduled_at: new Date(run.scheduled_at) } : {}),
    };
    if (merge) {
      // Live quota refresh may outlive admission and requires its original Pool.
      // Transaction-only repositories cannot launch that independent IO.
      if (!isConnectablePool(this.pool)) throw new Error("Merge resolution requires a live quota Pool");
      await admitAgentOriginRun(client as PoolClient, {
        spaceId: identity.spaceId,
        runId: run.id,
        job,
        source: liveQuotaSource(this.pool),
      });
      return;
    }
    await new PgJobQueueRepository(client).ensureAgentRunJob({
      job_type: "agent_run",
      space_id: identity.spaceId,
      ...job,
    });
  }

  /**
   * Returns the Run the admission already created, inside the admission
   * transaction. Do not finish the Run outside that transaction. Callers
   * share this exit.
   */
  private async finishTaskRunAdmission(
    admission: Awaited<ReturnType<PgTaskRepository["createTaskRunAdmission"]>>,
  ) {
    return admission.run;
  }

  /**
   * The remote-host half of task-run dispatch. It creates one Run
   * synchronously, exactly as the server branch above does. The Profile is
   * the deployment authority; this path adds only the Host thread and vendor
   * session continuity data.
   */
  private async prepareRemoteTaskRun(
    client: Queryable,
    identity: SpaceUserIdentity,
    task: TaskRow,
    target: NonNullable<Awaited<ReturnType<PgWorkspaceLocationRepository["resolveDispatchTarget"]>>>,
    agentId: string,
    body: Record<string, unknown>,
    /**
     * The Task's budget inputs, resolved once by the admission above so both
     * branches snapshot the same thing. A contract snapshot missing them is
     * a Run that escapes its own caps: `budgetEnforcement` reads
     * `budget_sources` to refuse an admission past `max_runs`, and a snapshot
     * without them admits every time.
     */
    budget: { maxRuns: number | null; taskPolicy: Record<string, unknown> },
    merge?: MergeResolutionAdmission,
  ) {
    // The merged task-run admission gate above already locked the active
    // Project and verified the caller's writer access before either adapter
    // branch was selected. Keep this method focused on remote topology and
    // runtime validation.
    if (!task.project_id) throw new TaskControlError(409, "Remote dispatch requires a Task Project");
    // Two safety models, not one rule with an exception (ADR 0016 §3). A paired
    // host serves its own registered owner and nobody else, because its safety
    // is the trust that owner already extends to their machine. The built-in
    // host has no owner and serves every Space of the instance — what makes
    // that safe is the per-Run namespace the daemon builds, and the
    // authorization is the Project write access the admission above already
    // checked.
    if (target.host_owner_user_id !== null && target.host_owner_user_id !== identity.userId) {
      throw new HttpError(403, "This workspace's host does not belong to you");
    }
    if (!target.host_online) throw new TaskControlError(409, "Host is offline");
    if (!target.execution_ready) throw new TaskControlError(409, "Workspace Location is not execution-ready");

    const prompt = optionalString(body.prompt);

    const threads = new PgHostThreadRepository(client);
    const threadId = optionalString(body.thread_id);
    let thread = threadId ? await threads.getForLocation(threadId, target.location_id, task.id) : null;
    if (threadId && !thread) throw new HttpError(404, "Task thread not found for this Workspace Location");
    if (thread?.execution_host_id && thread.execution_host_id !== target.host_id) {
      throw new TaskControlError(409, "Task thread is pinned to a different Host; start a new thread to change it");
    }
    const previousRun = thread ? await threadRunBinding(client, thread.id) : null;
    const inheritedProfileId = previousRun?.agent_id === agentId ? previousRun.runtime_profile_id : null;
    const requestedProfileId = optionalString(body.runtime_profile_id) ?? inheritedProfileId;
    const runtimeProfile = await requireTaskRuntimeProfile(client, identity.spaceId, agentId, requestedProfileId);
    if (runtimeProfile.execution_host_id !== target.host_id
      || !runtimeProfile.runtime_installation) {
      throw new TaskControlError(409, "Task Workspace Location and Runtime Profile must use the same Host with an installed CLI");
    }
    const runtimeKey = runtimeProfile.runtime_key;
    const installation = runtimeProfile.runtime_installation;
    const spec = getLocalCliRuntimeAdapterSpec(runtimeKey);
    if (!spec || spec.implementation_status !== "implemented" || spec.invocation.protocol !== "acp") {
      throw new TaskControlError(422, `Runtime Profile '${runtimeProfile.id}' does not select a supported ACP runtime`);
    }
    if (thread && thread.runtime_key !== runtimeKey) {
      throw new TaskControlError(409, "Task thread is pinned to a different runtime; start a new thread to change it");
    }
    if (thread && thread.runtime_installation !== installation) {
      throw new TaskControlError(409, "Task thread is pinned to a different installation; start a new thread to change it");
    }
    const available = hostInstallationIds(target.capabilities_json, runtimeKey);
    if (!available.includes(installation)) {
      throw new TaskControlError(422, `Host does not report installation '${installation}' of '${runtimeKey}'`);
    }
    if (!thread) {
      thread = await threads.create({
        executionHostId: target.host_id,
        workspaceLocationId: target.location_id,
        runtimeKey,
        runtimeInstallation: installation,
        createdByUserId: identity.userId,
        taskId: task.id,
      });
    }

    // A thread has one vendor session, so serialize dispatch admission and
    // refuse to resume that session while its prior Run is still active.
    const latestStatus = previousRun?.status;
    if (latestStatus && !isTerminalRunStatus(latestStatus)) {
      throw new TaskControlError(409, "This thread already has a Run in flight; wait for it to finish");
    }

    // Not `thread.agent_id`: a Task thread's is always null — `getForLocation`
    // selects on `agent_id IS NULL`, and `create` above never sets one — so
    // reading it would imply a case that cannot occur. A Room specialist's
    // Agent identity lives on its own Conversation thread, never this one.
    // The thread is the Location's, but the vendor session lives in the
    // profile of the Agent that last ran here (`resolveRuntimeProfileScope`).
    // A different Agent cannot resume it — the runtime would report no such
    // conversation and the thread would reset mid-turn — so the switch is
    // made at admission, where it is a recorded retirement rather than a
    // failure the next turn discovers.
    let resumeVendorSessionId = thread.vendor_session_id ?? null;
    const profileChanged = previousRun !== null
      && previousRun.agent_id === agentId
      && previousRun.runtime_profile_id !== runtimeProfile.id;
    if (resumeVendorSessionId && previousRun?.agent_id && previousRun.agent_id !== agentId) {
      await threads.resetLocationSession(thread.id);
      resumeVendorSessionId = null;
    } else if (resumeVendorSessionId && profileChanged) {
      await threads.resetLocationSession(thread.id);
      resumeVendorSessionId = null;
    }

    // A paired machine is `trusted_host`. The built-in host is `sandboxed`.
    // The read model uses this to decide whether the adapter consumed the
    // provider it recorded.
    const trustMode = target.execution_host_kind === "server" ? "sandboxed" : "trusted_host";
    // What a dispatched agent may call back with: the allowance belongs to
    // the dispatch scenario rather than to whichever Agent the thread names.
    // Without it a dispatched Run carries no grants at all and is offered no
    // way to say what it did.
    const allowance = [...dispatchToolAllowance()];
    const browser = merge ? undefined : await taskBrowserDispatch(client, identity.userId, agentId, task);
    if (browser) allowance.push(...browser.tools);

    const run = await new PgRunRepository(client, this.config).createQueuedRun({
      execution_kind: "agent",
      agent_id: agentId,
      space_id: identity.spaceId,
      user_id: identity.userId,
      mode: "live",
      run_type: "agent",
      trigger_origin: merge ? MERGE_RESOLUTION_TRIGGER_ORIGIN : PERSON_STARTED_TRIGGER_ORIGIN,
      runtime_profile_id: runtimeProfile.id,
      runtime_profile_selection_source: optionalString(body.runtime_profile_id) || inheritedProfileId ? "explicit" : "default",
      project_folder_id: task.project_folder_id,
      workspace_location_id: target.location_id,
      trust_mode: trustMode,
      host_task_thread_id: thread.id,
      visibility: browser?.privateRun ? "private" : undefined,
      project_id: task.project_id,
      prompt,
      instruction: optionalString(body.instruction) ?? defaultTaskInstruction(task),
      scheduled_at: toDbDate(body.scheduled_at),
      scenario_tool_allowance: [...allowance],
      capabilities_json: [...allowance],
      model_override_json: {
        host_thread: {
          schema_version: "host_thread.v1",
          thread_id: thread.id,
          runtime_session_id: resumeVendorSessionId,
        },
      },
      // The same snapshot the server branch writes. The two dispatch paths
      // differ in where the work runs, never in what the Task's contract is.
      contract_snapshot: {
        source: { kind: "task", id: task.id },
        project_id: task.project_id,
        project_folder_id: task.project_folder_id,
        acceptance_criteria_json: task.acceptance_criteria_json,
        definition_of_done: task.definition_of_done,
        required_outputs_json: task.required_outputs_json,
        risk_level: task.risk_level,
        max_runs: budget.maxRuns,
        max_attempts: positiveIntegerOrNull(body.max_attempts)
          ?? positiveIntegerOrNull(budget.taskPolicy.max_attempts),
        max_cost: task.max_cost,
        max_duration_seconds: task.max_duration_seconds,
        budget_precedence: numberValue(budget.taskPolicy.budget_precedence),
        budget_sources: budgetSourcesFromPolicy(budget.taskPolicy.budget_sources),
        route_hints_json: contractRouteHints(task.policy_json),
        ...(merge ? { task_merge_id: merge.mergeId } : {}),
      },
    });

    const now = new Date().toISOString();
    await client.query(
      `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (task_id, run_id) DO NOTHING`,
      [randomUUID(), identity.spaceId, task.id, run.id, optionalString(body.role) ?? "primary", now],
    );
    await this.enqueueTaskRunJob(client, identity, run, merge);
    if (body.set_task_in_progress !== false) {
      await markTaskRunStarted(client,{spaceId:identity.spaceId,userId:identity.userId,taskId:task.id,runId:run.id,at:now});
    }
    return {
      kind: "remote" as const,
      run: runToOut(runViewFor(run, identity.userId), null, { executes_remotely: true }),
    };
  }

  async requestPlanningRun(identity: SpaceUserIdentity, taskId: string, body: Record<string, unknown>, db: Queryable = this.pool) {
    return withQueryableTransaction(db, async (client) => {
      const observed=await getVisibleTaskRow(client,identity,taskId);
      if(!observed)throw new HttpError(404,"Task not found");
      if(observed.project_id){
        await lockActiveProjectForMutation(client,identity.spaceId,observed.project_id);
        await assertProjectWriterForMutation(client,identity.spaceId,observed.project_id,identity.userId);
      }
      const task=await getVisibleTaskRow(client,identity,taskId,{lock:true});
      if(!task)throw new HttpError(404,"Task not found");
      if(task.project_id!==observed.project_id)throw new TaskControlError(409,"Task Project changed; reload before planning");
      if (task.task_role !== "source") throw new TaskControlError(409, "Only source tasks can request Agent planning");
      const agentId = optionalString(body.agent_id) ?? task.assigned_agent_id;
      if (!agentId) throw new TaskControlError(422, "agent_id is required when the Task has no assigned agent");
      await assertRunnableAgent(client, identity.spaceId, agentId, "Planning Agent not found or inactive in this Space");
      const runtimeProfile = await requireTaskRuntimeProfile(
        client,
        identity.spaceId,
        agentId,
        optionalString(body.runtime_profile_id),
      );
      const referenceWorkflowVersionId = optionalString(body.reference_workflow_version_id);
      if (referenceWorkflowVersionId) {
        const reference = await client.query<{ id: string }>(
          `SELECT v.id
             FROM evolvable_asset_versions v
             JOIN evolvable_assets a ON a.id = v.asset_id
            WHERE v.id = $1
              AND a.asset_type = 'workflow_template'
              AND v.status = 'approved'
              AND (v.space_id IS NULL OR v.space_id = $2)
              AND (
                v.scope_type = 'system'
                OR (v.scope_type = 'space' AND v.scope_id = $2)
                OR (v.scope_type = 'project' AND v.scope_id IS NOT DISTINCT FROM $3)
              )`,
          [referenceWorkflowVersionId, identity.spaceId, task.project_id],
        );
        if (!reference.rows[0]) throw new HttpError(404, "Reference Workflow Version not found or not visible in this Space");
      }
      const budgetSources: RunBudgetSource[] = [{
        source: { kind: "task", id: task.id },
        max_runs: task.max_runs,
        max_cost: typeof task.max_cost === "number" ? task.max_cost : null,
        max_duration_seconds: typeof task.max_duration_seconds === "number" ? task.max_duration_seconds : null,
      }];
      await assertBudgetSourcesAvailable(client, identity.spaceId, budgetSources);
      const run = await new PgRunRepository(client, this.config).createQueuedRun({
        execution_kind: "agent",
        agent_id: agentId,
        space_id: identity.spaceId,
        user_id: identity.userId,
        mode: "live",
        run_type: "planning",
        trigger_origin: "manual",
        runtime_profile_id: runtimeProfile.id,
        runtime_profile_selection_source: optionalString(body.runtime_profile_id) ? "explicit" : "default",
        project_folder_id: task.project_folder_id,
        project_id: task.project_id,
        prompt: optionalString(body.prompt) ?? `Plan Task: ${task.title}`,
        instruction: optionalString(body.instruction) ?? planningInstruction(task, referenceWorkflowVersionId),
        workflow_version_id: referenceWorkflowVersionId,
        capabilities_json: ["task.plan.propose"],
        contract_snapshot: {
          source: { kind: "task", id: task.id },
          project_id: task.project_id,
          project_folder_id: task.project_folder_id,
          acceptance_criteria_json: task.acceptance_criteria_json,
          definition_of_done: task.definition_of_done,
          required_outputs_json: task.required_outputs_json,
          risk_level: task.risk_level,
          max_runs: task.max_runs,
          max_cost: task.max_cost,
          max_duration_seconds: task.max_duration_seconds,
          budget_sources: budgetSources,
          route_hints_json: { planning_task_id: task.id, reference_workflow_version_id: referenceWorkflowVersionId },
        },
      });
      const now = new Date().toISOString();
      await client.query(
        `INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
         VALUES ($1, $2, $3, $4, 'planning', $5) ON CONFLICT (task_id, run_id) DO NOTHING`,
        [randomUUID(), identity.spaceId, task.id, run.id, now],
      );
      await new PgJobQueueRepository(client).enqueue({
        job_type: "agent_run",
        space_id: identity.spaceId,
        user_id: identity.userId,
        agent_id: agentId,
        project_folder_id: task.project_folder_id,
        payload: { run_id: run.id, task_id: task.id, planning: true },
      });
      return runToOut(runViewFor(run, identity.userId), null, {
        executes_remotely: (await resolveRunRemoteness(client, [run])).has(run.id),
      });
    });
  }

  async listTaskRuns(identity: SpaceUserIdentity, taskId: string, limit: number, offset: number) {
    if (!(await getVisibleTaskRow(this.pool, identity, taskId))) throw new HttpError(404, "Task not found");
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM task_runs tr
         JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
        WHERE tr.space_id = $1 AND tr.task_id = $2
          AND ${runReadSql("$3")}`,
      [identity.spaceId, taskId, identity.userId],
    );
    const rows = await this.pool.query<TaskRunListRow>(
      `SELECT tr.id AS task_run_id, tr.space_id AS task_run_space_id, tr.task_id AS task_run_task_id,
              tr.run_id AS task_run_run_id, tr.role AS task_run_role, tr.created_at AS task_run_created_at,
              r.id, r.space_id, r.agent_id, r.agent_version_id, r.execution_kind, r.run_type,
              r.status, r.mode, r.prompt, r.instruction, r.project_folder_id, r.workspace_location_id, r.trust_mode, r.session_id,
              r.parent_run_id, r.project_id, r.scheduled_at, r.runtime_key, r.capability_id,
              r.model_provider_id, r.model_override_json, r.required_sandbox_level,
              r.contract_snapshot_json, r.workflow_version_id, r.trigger_origin,
              r.instructed_by_user_id, r.error_message, r.error_json, r.output_json,
              r.started_at, r.ended_at, r.created_at, r.updated_at,
              r.owner_user_id, r.visibility, r.access_level,
              ${contentAccessLevelSql({ definition: contentResourceDefinition("run")!, alias: "r", userExpr: "$3" })} AS effective_access_level
        FROM task_runs tr
         JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
        WHERE tr.space_id = $1 AND tr.task_id = $2
          AND ${runReadSql("$3")}
        ORDER BY tr.created_at DESC, tr.id DESC
        LIMIT $4 OFFSET $5`,
      [identity.spaceId, taskId, identity.userId, limit, offset],
    );
    const [usageByRun, remoteRuns] = await Promise.all([
      new PgUsageRepository(this.pool).summarizeRunUsageByRunIds(
        identity.spaceId,
        rows.rows.map((row) => row.id),
      ),
      // One query for the page, and only for rows that recorded a provider or
      // model — for anything else remoteness cannot change how it renders.
      resolveRunRemoteness(this.pool, rows.rows),
    ]);
    return page(
      rows.rows.map((row) => ({
        link: taskRunOutFromList(row),
        run: runToOut({ ...row, effective_access_level: domainRunAccessLevel(row, row.effective_access_level), usage: usageByRun.get(row.id) ?? null }, null, {
          executes_remotely: remoteRuns.has(row.id),
        }),
      })),
      countFromRow(total.rows[0]),
      limit,
      offset,
    );
  }

  async listTaskArtifacts(identity: SpaceUserIdentity, taskId: string, limit: number, offset: number) {
    if (!(await getVisibleTaskRow(this.pool, identity, taskId))) throw new HttpError(404, "Task not found");
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM task_artifacts ta
         JOIN tasks t ON t.id = ta.task_id AND t.space_id = ta.space_id
         JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
        WHERE ta.space_id = $1 AND ta.task_id = $2
          AND ${artifactReadSql("$3")}`,
      [identity.spaceId, taskId, identity.userId],
    );
    const rows = await this.pool.query<TaskArtifactRow>(
      `SELECT ta.id, ta.space_id, ta.task_id, ta.artifact_id, ta.run_id AS task_artifact_run_id,
              ta.role, ta.created_at,
              a.space_id AS artifact_space_id, a.run_id AS artifact_run_id, a.proposal_id, a.artifact_type,
              a.title, a.mime_type, a.visibility, a.created_at AS artifact_created_at,
              a.exportable AS artifact_exportable
         FROM task_artifacts ta
         JOIN tasks t ON t.id = ta.task_id AND t.space_id = ta.space_id
         JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
       WHERE ta.space_id = $1 AND ta.task_id = $2
          AND ${artifactReadSql("$3")}
        ORDER BY ta.created_at DESC, ta.id DESC
        LIMIT $4 OFFSET $5`,
      [identity.spaceId, taskId, identity.userId, limit, offset],
    );
    const items = await Promise.all(rows.rows.map(async row => taskArtifactOut({
      ...row,
      artifact_exportable: Boolean(row.artifact_exportable) && await artifactExportAvailable(this.pool, identity, row.artifact_id),
    })));
    return page(items, countFromRow(total.rows[0]), limit, offset);
  }

  async listTaskProposals(identity: SpaceUserIdentity, taskId: string, limit: number, offset: number) {
    if (!(await getVisibleTaskRow(this.pool, identity, taskId))) throw new HttpError(404, "Task not found");
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM task_proposals tp
         JOIN proposals p ON p.id = tp.proposal_id AND p.space_id = tp.space_id
         LEFT JOIN runs r ON r.id = p.created_by_run_id AND r.space_id = p.space_id
        WHERE tp.space_id = $1 AND tp.task_id = $2
          AND ${proposalReadSql("$3")}`,
      [identity.spaceId, taskId, identity.userId],
    );
    const rows = await this.pool.query<TaskProposalRow>(
      `SELECT tp.id, tp.space_id, tp.task_id, tp.proposal_id, tp.role, tp.created_at,
              p.space_id AS proposal_space_id, p.proposal_type, p.status, p.title,
              p.visibility, p.created_at AS proposal_created_at, p.preview, p.urgency,
              p.review_deadline, p.expires_at, p.created_by_run_id
         FROM task_proposals tp
         JOIN proposals p ON p.id = tp.proposal_id AND p.space_id = tp.space_id
         LEFT JOIN runs r ON r.id = p.created_by_run_id AND r.space_id = p.space_id
        WHERE tp.space_id = $1 AND tp.task_id = $2
          AND ${proposalReadSql("$3")}
        ORDER BY tp.created_at DESC, tp.id DESC
        LIMIT $4 OFFSET $5`,
      [identity.spaceId, taskId, identity.userId, limit, offset],
    );
    return page(rows.rows.map(taskProposalOut), countFromRow(total.rows[0]), limit, offset);
  }

  /**
   * `ownRight`: the Task judged as the reader alone (no oversight) before anything of its evaluations is queried — one
   * read only through the Space's oversight is refused as one never readable is (the personal Assistant's model read).
   */
  async listTaskEvaluations(identity: SpaceUserIdentity, taskId: string, limit: number, offset: number, { ownRight = false }: { ownRight?: boolean } = {}) {
    if (!(await getVisibleTaskRow(this.pool, identity, taskId, ownRight ? { includeOversight: false } : {}))) throw new HttpError(404, "Task not found");
    const total = await this.pool.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM task_evaluations te
        WHERE te.space_id = $1 AND te.task_id = $2 AND ${runInheritedReadSql("te.run_id", "te.space_id", "$3")}`,
      [identity.spaceId, taskId, identity.userId],
    );
    const rows = await this.pool.query<TaskEvaluationRow>(
      `SELECT te.id, te.space_id, te.task_id, te.run_id, te.run_evaluation_id, te.evaluator_type,
              te.evaluator_user_id, te.evaluator_agent_id, te.score, te.confidence, te.summary,
              te.checklist_json, te.known_issues_json,
              -- Only the evidence Artifacts this reader can read: an id is never an existence oracle.
              CASE WHEN jsonb_typeof(te.evidence_artifact_ids) = 'array' THEN (
                SELECT COALESCE(jsonb_agg(evidence.id ORDER BY evidence.ordinality), '[]'::jsonb)
                  FROM jsonb_array_elements_text(te.evidence_artifact_ids) WITH ORDINALITY AS evidence(id, ordinality)
                 WHERE EXISTS (SELECT 1 FROM artifacts a WHERE a.id = evidence.id AND a.space_id = te.space_id
                   AND ${artifactReadSql("$3")})
              ) ELSE te.evidence_artifact_ids END AS evidence_artifact_ids,
              te.recommendation, te.created_at
         FROM task_evaluations te
        WHERE te.space_id = $1 AND te.task_id = $2 AND ${runInheritedReadSql("te.run_id", "te.space_id", "$3")}
        ORDER BY te.created_at DESC, te.id DESC
        LIMIT $4 OFFSET $5`,
      [identity.spaceId, taskId, identity.userId, limit, offset],
    );
    return page(rows.rows.map(taskEvaluationOut), countFromRow(total.rows[0]), limit, offset);
  }

  async createTaskEvaluation(identity: SpaceUserIdentity, taskId: string, body: Record<string, unknown>, db: Queryable = this.pool) {
    return withQueryableTransaction(db, (client) => this.createTaskEvaluationIn(client, identity, taskId, body));
  }

  private async createTaskEvaluationIn(
    client: Queryable,
    identity: SpaceUserIdentity,
    taskId: string,
    body: Record<string, unknown>,
  ) {
    const task = await getVisibleTaskRow(client, identity, taskId);
    if (!task) throw new HttpError(404, "Task not found");
    // The newest evaluation decides the close gate for everyone, so recording
    // one is a write to the Task: a Project viewer may read it, not judge it,
    // and an archived Project takes no new judgements.
    if (task.project_id) {
      await lockActiveProjectForMutation(client, identity.spaceId, task.project_id);
      await assertProjectWriterForMutation(client, identity.spaceId, task.project_id, identity.userId);
    }
    const score = bounded01(body.score, "score");
    const confidence = bounded01(body.confidence, "confidence");
    const runId = optionalString(body.run_id);
    if (runId) {
      // The Run must be one this person can read, not merely one that exists:
      // 422-versus-201 is otherwise an existence oracle for Runs they cannot
      // see, and the evaluation they attach to it then decides the close gate
      // for everyone while `listTaskEvaluations` hides it from them.
      const link = await client.query<{ id: string }>(
        `SELECT tr.id
           FROM task_runs tr
           JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
          WHERE tr.space_id = $1 AND tr.task_id = $2 AND tr.run_id = $3
            AND ${runReadSql("$4")}`,
        [identity.spaceId, taskId, runId, identity.userId],
      );
      if (!link.rows[0]) throw new TaskControlError(422, "run_id must be linked to the task through TaskRun");
    }
    const evidenceArtifactIds = Array.isArray(body.evidence_artifact_ids)
      ? body.evidence_artifact_ids.filter((value): value is string => typeof value === "string")
      : null;
    if (evidenceArtifactIds?.length) {
      const distinct = [...new Set(evidenceArtifactIds)];
      const linked = await client.query<{ total: string }>(
        `SELECT count(DISTINCT ta.artifact_id)::text AS total
           FROM task_artifacts ta
           JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
          WHERE ta.space_id = $1 AND ta.task_id = $2 AND ta.artifact_id::text = ANY($3::text[])
            AND ($4::varchar IS NULL OR ta.run_id = $4)
            AND ${artifactReadSql("$5")}`,
        [identity.spaceId, taskId, distinct, runId, identity.userId],
      );
      if (countFromRow(linked.rows[0]) !== distinct.length) {
        throw new TaskControlError(422, "evidence_artifact_ids must be linked to the task through TaskArtifact");
      }
    }
    const now = new Date().toISOString();
    const result = await client.query<TaskEvaluationRow>(
      `INSERT INTO task_evaluations (
         id, space_id, task_id, run_id, evaluator_type, evaluator_user_id,
         score, confidence, summary, checklist_json, known_issues_json,
         evidence_artifact_ids, recommendation, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::float, $8::float, $9, $10::jsonb, $11::jsonb, $12::jsonb, $13, $14)
       RETURNING id, space_id, task_id, run_id, run_evaluation_id, evaluator_type,
                 evaluator_user_id, evaluator_agent_id, score, confidence, summary,
                 checklist_json, known_issues_json, evidence_artifact_ids,
                 recommendation, created_at`,
      [
        randomUUID(),
        identity.spaceId,
        taskId,
        runId,
        requiredString(body.evaluator_type, "evaluator_type"),
        identity.userId,
        score,
        confidence,
        optionalString(body.summary),
        JSON.stringify(optionalObject(body.checklist_json)),
        JSON.stringify(Array.isArray(body.known_issues_json) ? body.known_issues_json : null),
        JSON.stringify(evidenceArtifactIds),
        optionalString(body.recommendation),
        now,
      ],
    );
    return taskEvaluationOut(result.rows[0]!);
  }

  private async getBoardFrom(db: Queryable, identity: SpaceUserIdentity, boardId: string) {
    const row = await db.query<BoardRow>(`SELECT ${BOARD_COLUMNS} FROM boards WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`, [identity.spaceId, boardId]);
    const board = row.rows[0];
    if (!board) return null;
    const columns = await db.query<BoardColumnRow>(
      `SELECT ${BOARD_COLUMN_COLUMNS} FROM board_columns WHERE space_id = $1 AND board_id = $2 AND deleted_at IS NULL ORDER BY position, id`,
      [identity.spaceId, boardId],
    );
    return { ...boardOut(board), columns: columns.rows.map(boardColumnOut) };
  }
}

async function getVisibleTaskRow(
  db: Queryable,
  identity: SpaceUserIdentity,
  taskId: string,
  options: { lock?: boolean; full?: boolean; includeOversight?: false } = {},
): Promise<TaskRow | null> {
  const result = await db.query<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM tasks t
      WHERE t.space_id = $1 AND t.id = $2 AND ${taskReadableSql("t", "$3", options.includeOversight === false ? { includeOversight: false } : undefined)}
        ${options.full ? `AND ${contentAccessLevelSql({definition:contentResourceDefinition("task")!,alias:"t",userExpr:"$3"})}='full'` : ""}${options.lock ? " FOR UPDATE OF t" : ""}`,
    [identity.spaceId, taskId, identity.userId],
  );
  return result.rows[0] ?? null;
}

async function assertRunnableAgent(
  db: Queryable,
  spaceId: string,
  agentId: string,
  message = "Agent not found or inactive in this Space",
): Promise<void> {
  const result = await db.query<{ id: string }>(
    `SELECT id
       FROM agents
      WHERE space_id = $1
        AND id = $2
        AND status = 'active'
        AND agent_kind <> 'system_assistant'
      LIMIT 1`,
    [spaceId, agentId],
  );
  if (!result.rows[0]) throw new HttpError(404, message);
}

function buildTaskWhere(identity: SpaceUserIdentity, filters: { boardId: string | null; projectFolderId: string | null; projectId: string | null; status: string | null; priority?: string | null; riskLevel?: string | null; taskType?: string | null; assignedToMe: boolean; q: string | null }) {
  const params: unknown[] = [identity.spaceId, identity.userId];
  const clauses = [
    "t.space_id = $1",
    "t.deleted_at IS NULL",
    contentReadSql("task", "t", "$2"),
  ];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.boardId) clauses.push(`t.board_id = ${add(filters.boardId)}`);
  if (filters.projectFolderId) clauses.push(`t.project_folder_id = ${add(filters.projectFolderId)}`);
  if (filters.projectId) clauses.push(`t.project_id = ${add(filters.projectId)}`);
  if (filters.status) clauses.push(`t.status = ${add(filters.status)}`);
  if (filters.priority) clauses.push(`t.priority = ${add(filters.priority)}`);
  if (filters.riskLevel) clauses.push(`t.risk_level = ${add(filters.riskLevel)}`);
  if (filters.taskType) clauses.push(`t.task_type = ${add(filters.taskType)}`);
  // The same chain the Board, Needs You and `/me/tasks` use. Do not keep a
  // third definition of "mine". A Task an Agent has claimed is the Agent's.
  if (filters.assignedToMe) clauses.push(`${responsibleUserSql("t", "fp")} = $2`);
  if (filters.q) {
    const queryParam = add(`%${escapeLikePattern(filters.q)}%`);
    clauses.push(`(t.title ILIKE ${queryParam} ESCAPE '\\' OR t.description ILIKE ${queryParam} ESCAPE '\\')`);
  }
  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

function positiveIntegerOrNull(value: unknown): number | null {
  const parsed = numberValue(value);
  return parsed !== null && Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function taskStatus(value: unknown): string | null {
  const status = optionalString(value);
  if (status !== null && !TASK_STATUSES.has(status)) {
    throw new TaskControlError(422, "task status must be inbox, ready, in_progress, waiting_for_review, blocked, done, or cancelled");
  }
  return status;
}

function defaultNumber(value: unknown, fallback: number): number | null {
  return value === undefined ? fallback : numberValue(value);
}

function planningInstruction(task: TaskRow, referenceWorkflowVersionId: string | null): string {
  return [
    `Create a structured execution Plan for source Task '${task.title}'.`,
    task.description ? `Goal: ${task.description}` : null,
    `Task contract: ${JSON.stringify({ acceptance_criteria_json: task.acceptance_criteria_json ?? null, definition_of_done: task.definition_of_done ?? null, required_outputs_json: task.required_outputs_json ?? null, risk_level: task.risk_level, max_runs: task.max_runs, max_cost: task.max_cost, max_duration_seconds: task.max_duration_seconds })}`,
    referenceWorkflowVersionId ? `Use workflow version '${referenceWorkflowVersionId}' as an optional reference only; do not treat it as the execution source.` : null,
    "Use the task.plan.propose tool with a validated workflow_definition.v1 object. For every downstream node that consumes an upstream result, declare input_bindings from its direct depends_on nodes; do not rely on dependency order alone. Do not claim that any node has already executed.",
  ].filter(Boolean).join("\n\n");
}

function isConnectablePool(db: Queryable): db is Pool {
  return "connect" in db && typeof db.connect === "function";
}

async function taskBrowserDispatch(db: Queryable, user: string, agent: string, task: TaskRow) {
  if (task.owner_user_id !== user || task.status === "done" || task.status === "cancelled") return;
  const row = (await db.query<{ settings: unknown }>(
    `SELECT g.settings FROM browser_grants g
     JOIN agents a ON a.id=g.agent_id AND a.owner_user_id=g.user_id AND a.space_id=$4
     JOIN hosts h ON h.id=g.host_id AND h.owner_user_id=g.user_id AND h.kind='remote'
     WHERE g.user_id=$1 AND g.agent_id=$2 AND g.task_key=$3 AND NOT g.paused
       AND h.status IN ('online','offline') FOR SHARE OF g`,
    [user, agent, task.id, task.space_id],
  )).rows[0];
  const grant = BrowserSettingsSchema.safeParse(row?.settings);
  if (!grant.success || !grant.data.task_scope) return;
  const settings = grant.data;
  const privateRun = task.visibility === "private" && task.project_id === null;
  if (settings.existing_tab ? !privateRun : !settings.share_counts) return;
  const tools: (typeof BROWSER_PAGE_ACTION | typeof BROWSER_INTERACTION_ACTION)[] = [BROWSER_PAGE_ACTION];
  if ((settings.edit || settings.unknown_effects) &&
      (settings.existing_tab || (settings.summary && settings.shared_controls?.length))) {
    tools.push(BROWSER_INTERACTION_ACTION);
  }
  return { privateRun, tools };
}
