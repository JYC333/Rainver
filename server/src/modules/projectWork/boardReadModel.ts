import { referenceReadableSql } from "../inquiry/problemReferences.js";
import { threadReadableSql } from "../inquiry/threadAccess.js";
import {
  MAX_DAYS_AHEAD,
  ProjectTasksAheadQuerySchema,
  type ProjectBoardCard,
  type ProjectBoardResponse,
  type ProjectMovingTasksResponse,
  type ProjectTaskGlance,
  type ProjectTasksAheadResponse,
  type TaskWorkViewResponse,
} from "@rainver/protocol";
import { dateIso, HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import {
  artifactReadSql,
  contentAccessLevelSql,
  contentReadSql,
  runInheritedReadSql,
  runReadSql,
} from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { artifactReadLevel } from "../artifacts/repository.js";
import { assertProjectReadable, canWriteProject } from "../projects/access.js";
import { ATTENTION_SHOWN } from "../projects/attentionRegistry.js";
import { completionFrom } from "./completion.js";
import { declaredRequiredOutputs } from "./settlement.js";
import { PERSON_ONLY_STATUSES, responsibleActorOf, responsibleAgentSql, responsibleUserSql } from "./responsibility.js";
import { readProjectColumns, columnForTask, UNASSIGNED_COLUMN } from "../tasks/boardColumns.js";

/**
 * The Board and the Task work view.
 *
 * Both answer questions the client cannot answer from the domain rows alone —
 * the Task status, who is on the hook, why it cannot close — and both
 * are read models over facts that already exist. Reconstructing any of it in
 * the browser would put a second copy of the rules where nothing can test it
 * against the write path.
 */

interface BoardCardRow {
  id: string;
  title: string;
  column_id: string | null;
  status: string;
  priority: string;
  risk_level: string;
  due_at: string | null;
  due_date_only: boolean;
  start_after: string | null;
  updated_at: string;
  completed_at: string | null;
  blocked_reason: string | null;
  required_outputs_json: unknown;
  responsible_user_id: string | null;
  responsible_agent_id: string | null;
  responsible_user_name: string | null;
  responsible_agent_name: string | null;
  active_run_count: string | number;
  latest_run_status: string | null;
  evaluation_recommendation: string | null;
  present_outputs: string[] | null;
}

/** Statuses whose cards the Board does not show. */
export const ARCHIVED_CARD_STATUSES = ["cancelled"];

/**
 * Where a card is drawn when its status is not itself a column.
 *
 * `blocked` is an overlay, not a lane — but it is still a status, so without
 * this a held-up Task would be fetched, counted, and then drawn nowhere:
 * invisible and unreachable by drag, which is the opposite of what a Board is
 * for. It is drawn where the work sits, wearing its red edge.
 */
export const COLUMN_FOR_STATUS: Record<string, string> = { blocked: "in_progress" };

/** `active.total`: how many Runs of Task `t` that `$3` may read are not over. */
const ACTIVE_RUNS = `
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS total
        FROM task_runs tr
        JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
       WHERE tr.task_id = t.id AND tr.space_id = t.space_id
         AND ${runReadSql("$3")}
         AND r.status NOT IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned', 'waiting_for_review')
    ) active ON true
`;

const CARD_ACTORS_AND_ACTIVE_RUNS = `
    FROM tasks t
    JOIN projects p ON p.id = t.project_id AND p.space_id = t.space_id
    LEFT JOIN users ru ON ru.id = ${responsibleUserSql("t", "p")}
    LEFT JOIN agents ra ON ra.id = ${responsibleAgentSql("t")}
    ${ACTIVE_RUNS}
`;

const CARD_SELECT = `
  SELECT t.id, t.title, t.column_id, t.status, t.priority, t.risk_level, t.due_at, t.due_date_only, t.start_after, t.updated_at, t.completed_at,
         t.blocked_reason, t.required_outputs_json,
         ${responsibleUserSql("t", "p")} AS responsible_user_id,
         ${responsibleAgentSql("t")} AS responsible_agent_id,
         ru.display_name AS responsible_user_name,
         ra.name AS responsible_agent_name,
         COALESCE(active.total, 0) AS active_run_count,
         latest.status AS latest_run_status,
         ev.recommendation AS evaluation_recommendation,
         COALESCE(outputs.present, '{}') AS present_outputs
${CARD_ACTORS_AND_ACTIVE_RUNS}
    LEFT JOIN LATERAL (
      SELECT r.id, r.status
        FROM task_runs tr
        JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
       WHERE tr.task_id = t.id AND tr.space_id = t.space_id
         AND tr.role NOT IN ('planning', 'review', 'merge')
         AND ${runReadSql("$3")}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1
    ) latest ON true
    LEFT JOIN LATERAL (
      SELECT e.recommendation
        FROM task_evaluations e
       WHERE e.space_id = t.space_id AND e.task_id = t.id AND e.run_id = latest.id
       ORDER BY e.created_at DESC, e.id DESC
       LIMIT 1
    ) ev ON true
    LEFT JOIN LATERAL (
      SELECT array_agg(DISTINCT lower(a.artifact_type)) AS present
        FROM task_artifacts ta
        JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
       WHERE ta.space_id = t.space_id AND ta.task_id = t.id AND ta.role = 'output'
         AND ${artifactReadSql("$3")}
    ) outputs ON true
`;

type GlanceRow = Pick<BoardCardRow, "id" | "title" | "status" | "due_at" | "due_date_only" | "updated_at" | "responsible_agent_id" | "responsible_user_id"
  | "responsible_agent_name" | "responsible_user_name" | "active_run_count">;
const GLANCE_SELECT = `
  SELECT t.id, t.title, t.status, t.due_at, t.due_date_only, t.updated_at,
         ${responsibleUserSql("t", "p")} AS responsible_user_id, ${responsibleAgentSql("t")} AS responsible_agent_id,
         ru.display_name AS responsible_user_name, ra.name AS responsible_agent_name, active.total AS active_run_count
  ${CARD_ACTORS_AND_ACTIVE_RUNS}
`;
const glanceOf = (row: GlanceRow): ProjectTaskGlance => ({
  id: row.id, title: row.title, status: row.status, due_at: dateIso(row.due_at), due_date_only: row.due_date_only, updated_at: dateIso(row.updated_at)!,
  responsible: responsibleActorOf(row), active_run_count: Number(row.active_run_count),
});

export async function getProjectMovingCards(db: Queryable, identity: SpaceUserIdentity, projectId: string): Promise<ProjectMovingTasksResponse> {
  await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
  const rows = await db.query<GlanceRow>(
    `${GLANCE_SELECT}
      WHERE t.space_id = $1 AND t.project_id = $2 AND t.deleted_at IS NULL
        AND t.status NOT IN ('done', 'cancelled')
        AND (t.status = 'in_progress' OR (${responsibleAgentSql("t")}) IS NOT NULL)
        AND ${contentReadSql("task", "t", "$3")}
      ORDER BY active.total DESC, t.updated_at DESC, t.id DESC LIMIT 6`,
    [identity.spaceId, projectId, identity.userId],
  );
  return { cards: rows.rows.map(row => {
    const { status: _status, updated_at: _updated, ...card } = glanceOf(row);
    return card;
  }) };
}

/** How many of the reader's own Tasks in progress the front page offers to go on with. */
const CONTINUED_SHOWN = 2;
/** How many Tasks due in the days ahead the front page takes; beyond that it says there are more and the Board has them. */
const AHEAD_SHOWN = 100;

/**
 * What the front page needs of the Board: the open Tasks due in the days it
 * looks ahead, and the reader's own Tasks in progress that nobody runs and that
 * have no date there. The page leaves out of the latter what it already lists
 * as needing attention, so as many more are read as it can list. The days are
 * the reader's (`ProjectTasksAheadQuery`); the page reads each card's day again
 * with the rule it writes the date with.
 */
export async function getProjectTasksAhead(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, query: Record<string, string | undefined>,
): Promise<ProjectTasksAheadResponse> {
  await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
  const parsed = ProjectTasksAheadQuerySchema.safeParse({ first_day: query.first_day, last_day: query.last_day, starts_at: query.starts_at, ends_at: query.ends_at });
  if (!parsed.success) throw new HttpError(422, `The days ahead need first_day, last_day, starts_at and ends_at, over at most ${MAX_DAYS_AHEAD} days`);
  const days = parsed.data;
  // A date is stored as that day's midnight in UTC and is the same date everywhere.
  const ahead = `COALESCE(CASE WHEN t.due_date_only THEN (t.due_at AT TIME ZONE 'UTC')::date BETWEEN $4::date AND $5::date
                      ELSE t.due_at >= $6::timestamptz AND t.due_at < $7::timestamptz END, false)`;
  // A Project can have any number of Tasks due in those days. Whoever is cut loses the farthest ones, and others' before the reader's own.
  // The reader's time zone is not known here, so the day of a due with a time is counted in 24 hours. After the clocks change it can be off by
  // one for a due within an hour of midnight, which moves only who is cut: the page reads the day of each card it gets again.
  const day = `CASE WHEN t.due_date_only THEN (t.due_at AT TIME ZONE 'UTC')::date - $4::date ELSE floor(extract(epoch FROM t.due_at - $6::timestamptz) / 86400) END`;
  const rows = await db.query<GlanceRow & { place: number | null }>(
    `WITH readable AS NOT MATERIALIZED (
       SELECT t.* FROM tasks t WHERE t.space_id = $1 AND t.project_id = $2 AND t.deleted_at IS NULL AND ${contentReadSql("task", "t", "$3")}
     ), due AS (
       SELECT t.id, row_number() OVER (ORDER BY ${day}, (${responsibleUserSql("t", "p")} IS DISTINCT FROM $3), t.updated_at DESC, t.id DESC) AS place
         FROM readable t JOIN projects p ON p.id = t.project_id AND p.space_id = t.space_id
        WHERE t.status NOT IN ('done', 'cancelled') AND ${ahead}
        ORDER BY place LIMIT ${AHEAD_SHOWN + 1}
     ), own AS (
       SELECT t.id FROM readable t JOIN projects p ON p.id = t.project_id AND p.space_id = t.space_id ${ACTIVE_RUNS}
        WHERE t.status = 'in_progress' AND active.total = 0 AND NOT ${ahead}
          AND ${responsibleUserSql("t", "p")} = $3
        ORDER BY t.updated_at DESC, t.id DESC LIMIT $8::int
     )
     SELECT card.*, due.place FROM (${GLANCE_SELECT}
      WHERE t.space_id = $1 AND t.id IN (SELECT id FROM due UNION ALL SELECT id FROM own)) card
      LEFT JOIN due ON due.id = card.id
      ORDER BY card.updated_at DESC, card.id DESC`,
    [identity.spaceId, projectId, identity.userId, days.first_day, days.last_day, days.starts_at, days.ends_at, ATTENTION_SHOWN + CONTINUED_SHOWN],
  );
  return { cards: rows.rows.filter(row => !(Number(row.place) > AHEAD_SHOWN)).map(glanceOf), more_ahead: rows.rows.some(row => Number(row.place) > AHEAD_SHOWN) };
}

/** For each of these Tasks, how many of its Runs this reader may see are not over: the number its card shows. */
export async function activeRunCounts(db: Queryable, identity: SpaceUserIdentity, taskIds: readonly string[]): Promise<Map<string, number>> {
  if (!taskIds.length) return new Map();
  const rows = await db.query<{ id: string; total: number }>(
    `SELECT t.id, active.total FROM tasks t ${ACTIVE_RUNS} WHERE t.space_id = $1 AND t.id = ANY ($2::text[])`,
    [identity.spaceId, taskIds, identity.userId],
  );
  return new Map(rows.rows.map(row => [row.id, Number(row.total)]));
}

export async function getProjectBoard(
  db: Queryable,
  identity: SpaceUserIdentity,
  projectId: string,
): Promise<ProjectBoardResponse> {
  await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
  const project = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM projects WHERE id = $1 AND space_id = $2`,
    [projectId, identity.spaceId],
  );
  const projectRow = project.rows[0];
  if (!projectRow) throw new HttpError(404, "Project not found");

  const cardRows = await db.query<BoardCardRow>(
    `${CARD_SELECT}
      WHERE t.space_id = $1 AND t.project_id = $2 AND t.deleted_at IS NULL
        AND t.status <> ALL ($4::text[])
        AND ${contentReadSql("task", "t", "$3")}
      ORDER BY t.updated_at DESC, t.id DESC`,
    [identity.spaceId, projectId, identity.userId, ARCHIVED_CARD_STATUSES],
  );

  // Attached outputs come back with the card, so the completion answer costs
  // no extra round trip. Do not ask per card. That turns one Board load into
  // one query per Task that declared anything.
  const configured = await readProjectColumns(db, identity.spaceId, projectId);
  const cards: ProjectBoardCard[] = cardRows.rows.map((row) => {
    const declared = declaredRequiredOutputs(row.required_outputs_json);
    const present = new Set(row.present_outputs ?? []);
    const missingOutputs = declared.filter((token) => !present.has(token));
    return ({
      id: row.id,
      title: row.title,
      status: row.status,
      column_key: columnForTask(row, configured.columns),
      priority: row.priority,
      risk_level: row.risk_level,
      due_at: dateIso(row.due_at),
      due_date_only: row.due_date_only,
      start_after: dateIso(row.start_after),
      updated_at: dateIso(row.updated_at)!,
      completed_at: dateIso(row.completed_at),
      responsible: responsibleActorOf(row),
      active_run_count: Number(row.active_run_count) || 0,
      latest_run_status: row.latest_run_status,
      evaluation_recommendation: row.evaluation_recommendation,
      blocked_reason: row.blocked_reason,
      completion: completionFrom(
        row.evaluation_recommendation,
        row.evaluation_recommendation !== null,
        missingOutputs,
      ),
    });
  });

  const source = [...configured.columns];
  if(cards.some(c=>c.column_key===UNASSIGNED_COLUMN)) source.push({key:UNASSIGNED_COLUMN,label:"Unassigned",status_key:"",wip_limit:null,board_id:null});
  const columns = source.map(column=>({...column,count:cards.filter(c=>c.column_key===column.key).length}));
  return {
    project: { id: projectRow.id, name: projectRow.name },
    columns,
    columns_revision: configured.revision,
    cards,
    viewer_user_id: identity.userId,
    viewer_can_write: await canWriteProject(db, identity.spaceId, projectId, identity.userId),
    filters: {
      all: cards.length,
      mine: cards.filter((card) => card.responsible.kind === "user" && card.responsible.id === identity.userId).length,
      agent_held: cards.filter((card) => card.responsible.kind === "agent").length,
      // The statuses the responsibility chain hands back, and the same set the
      // Board's own filter lists — a badge that disagreed with the list it
      // opens sends someone to look for a card that is not there. The
      // attention adapter additionally interrupts on *overdue*, which is a
      // date rather than a status and deliberately not badged here.
      needs_me: cards.filter((card) =>
        (PERSON_ONLY_STATUSES as readonly string[]).includes(card.status)
        && card.responsible.kind === "user"
        && card.responsible.id === identity.userId).length,
    },
  };
}

const WORK_VIEW_EVENT_LIMIT = 50;
const RUN_ACCESS = contentResourceDefinition("run")!;
const WORK_VIEW_RUN_LIMIT = 5;

/** A Task's work view as its browser route serves it (`readTaskWorkView` with the default reach). */
export async function getTaskWorkView(db: Queryable, identity: SpaceUserIdentity, taskId: string): Promise<TaskWorkViewResponse> {
  return (await readTaskWorkView(db, identity, taskId)).view;
}

/**
 * The objects a work view's evaluation and output types rest on (`readTaskWorkView`): the Run its evaluation is of
 * (`evaluationRun`, null with no evaluation) and, for each present output type, the one Artifact that supplies it
 * (`outputArtifacts`, the newest readable output of that type).
 */
export interface TaskWorkSupport { evaluationRun: string | null; outputArtifacts: string[] }

/**
 * A Task's work view with what supports it. `includeOversight: false` reads the whole view as the person alone — the
 * Task, its latest execution Run's evaluation, its Runs, its present outputs and recent events, and the completion
 * judged from exactly those — never widened by the Space's oversight (the personal Assistant's model copy,
 * `tasks.work`). Read so, the evaluation is given only while the person reads its Run in full in their own right (it
 * carries what was said of that Run's work), and an output counts only while its Artifact passes its own detail gate
 * (`artifactReadLevel` as the person alone: its Room, research and retrieval origins, and a Source-derived body's Source
 * item or snapshot origin without oversight): each is what a release pins through that object's own
 * gate (`TaskWorkSupport`). The browser view keeps the default reach.
 */
export async function readTaskWorkView(
  db: Queryable,
  identity: SpaceUserIdentity,
  taskId: string,
  options: {
    includeOversight?: boolean;
    /**
     * Read as the person alone: the output Artifacts among these that may supply their type, in place of each one's own
     * detail gate (the personal Assistant's model copy judges each by its release, `tasks.work`). One it leaves out
     * supplies nothing, and an older readable output of its type may supply it instead.
     */
    admitsOutputs?: (artifactIds: readonly string[]) => Promise<ReadonlySet<string>>;
  } = {},
): Promise<{ view: TaskWorkViewResponse; support: TaskWorkSupport }> {
  const own = options.includeOversight === false;
  const reach = own ? { includeOversight: false } : undefined;
  const taskResult = await db.query<{
    id: string;
    project_id: string | null;
    title: string;
    status: string;
    definition_of_done: string | null;
    required_outputs_json: unknown;
    completed_at: string | null;
    responsible_user_id: string | null;
    responsible_agent_id: string | null;
    responsible_user_name: string | null;
    responsible_agent_name: string | null;
  }>(
    `SELECT t.id, t.project_id, t.title, t.status, t.definition_of_done,
            t.required_outputs_json, t.completed_at,
            ${responsibleUserSql("t", "p")} AS responsible_user_id,
            ${responsibleAgentSql("t")} AS responsible_agent_id,
            ru.display_name AS responsible_user_name,
            ra.name AS responsible_agent_name
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id AND p.space_id = t.space_id
       LEFT JOIN users ru ON ru.id = ${responsibleUserSql("t", "p")}
       LEFT JOIN agents ra ON ra.id = ${responsibleAgentSql("t")}
      WHERE t.space_id = $1 AND t.id = $2 AND t.deleted_at IS NULL
        AND ${contentReadSql("task", "t", "$3", reach)}`,
    [identity.spaceId, taskId, identity.userId],
  );
  const task = taskResult.rows[0];
  if (!task) throw new HttpError(404, "Task not found");

  const declared = declaredRequiredOutputs(task.required_outputs_json);

  const [evaluation, events, runs, presentOutputs, links] = await Promise.all([
    // The evaluation of the latest **execution** Run — the same one completion
    // is judged against. Showing the Task's newest evaluation instead let a
    // planning Run's verdict render as "accept" directly above "no evaluation
    // has accepted the result".
    db.query<{ id: string; run_id: string; recommendation: string | null; summary: string | null; created_at: string }>(
      `SELECT e.id, e.run_id, e.recommendation, e.summary, e.created_at
         FROM task_evaluations e
        WHERE e.space_id = $1 AND e.task_id = $2
          AND e.run_id = (
            SELECT tr.run_id
              FROM task_runs tr
              JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
             WHERE tr.task_id = $2 AND tr.space_id = $1
               AND tr.role NOT IN ('planning', 'review', 'merge')
               AND ${runReadSql("$3", "r", reach)}
             ORDER BY r.created_at DESC, r.id DESC
             LIMIT 1
          )
          ${own ? `AND EXISTS (SELECT 1 FROM runs evaluated WHERE evaluated.id = e.run_id AND evaluated.space_id = e.space_id
            AND ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "evaluated", userExpr: "$3", includeOversight: false })} = 'full')` : ""}
        ORDER BY e.created_at DESC, e.id DESC LIMIT 1`,
      [identity.spaceId, taskId, identity.userId],
    ),
    db.query<{
      id: string; event_kind: string; occurred_at: string; data_json: Record<string, unknown>;
      actor_user_id: string | null; actor_agent_id: string | null;
      actor_user_name: string | null; actor_agent_name: string | null; actor_service: string | null;
    }>(
      `SELECT e.id, e.event_kind, e.occurred_at, e.data_json,
              a.user_id AS actor_user_id, a.agent_id AS actor_agent_id,
              au.display_name AS actor_user_name, ag.name AS actor_agent_name,
              a.service_name AS actor_service
         FROM project_work_events e
         JOIN actors a ON a.id = e.actor_id
         LEFT JOIN users au ON au.id = a.user_id
         LEFT JOIN agents ag ON ag.id = a.agent_id
        WHERE e.space_id = $1 AND e.subject_type = 'task' AND e.subject_id = $2
          AND ${runInheritedReadSql("e.data_json->>'run_id'", "e.space_id", "$3", reach)}
          AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(e.data_json->'reference_refs','[]'::jsonb)) work_ref WHERE NOT COALESCE(${referenceReadableSql("work_ref","$3","e.space_id","e.project_id",reach)},false))
        -- seq, not id: two events of one advancement chain are written in the
        -- same transaction and share a millisecond, and a v4 UUID tiebreak
        -- would order them at random, so the tab could call the earlier one
        -- the latest.
        ORDER BY e.occurred_at DESC, e.seq DESC
        LIMIT ${WORK_VIEW_EVENT_LIMIT}`,
      [identity.spaceId, taskId, identity.userId],
    ),
    db.query<{ id: string; status: string; role: string; created_at: string }>(
      `SELECT r.id, r.status, tr.role, r.created_at
         FROM task_runs tr
         JOIN runs r ON r.id = tr.run_id AND r.space_id = tr.space_id
        WHERE tr.space_id = $1 AND tr.task_id = $2
          AND ${runReadSql("$3", "r", reach)}
        ORDER BY r.created_at DESC, r.id DESC
        LIMIT ${WORK_VIEW_RUN_LIMIT}`,
      [identity.spaceId, taskId, identity.userId],
    ),
    // Newest first, so the first readable Artifact of a type is the one that supplies it.
    db.query<{ id: string; artifact_type: string }>(
      `SELECT DISTINCT a.id, lower(a.artifact_type) AS artifact_type, a.created_at
         FROM task_artifacts ta
         JOIN artifacts a ON a.id = ta.artifact_id AND a.space_id = ta.space_id
        WHERE ta.space_id = $1 AND ta.task_id = $2 AND ta.role = 'output'
          AND ${artifactReadSql("$3", "a", reach)}
        ORDER BY a.created_at DESC, a.id DESC`,
      [identity.spaceId, taskId, identity.userId],
    ),
    db.query<{ entity_type: string; entity_id: string; role: string }>(
      `SELECT entity_type, entity_id, role
         FROM task_entity_links l
        WHERE l.space_id = $1 AND l.task_id = $2
          AND (l.entity_type<>'inquiry_thread' OR EXISTS(SELECT 1 FROM space_objects linked_thread WHERE linked_thread.id=l.entity_id AND linked_thread.space_id=l.space_id AND linked_thread.primary_project_id=$4 AND ${referenceReadableSql("jsonb_build_object('type','task','id',$2::text)","$3","l.space_id","$4")} AND ${threadReadableSql("linked_thread","$3","read_content")}))
        ORDER BY created_at ASC, id ASC`,
      [identity.spaceId, taskId,identity.userId,task.project_id],
    ),
  ]);

  const evaluationRow = evaluation.rows[0];
  // The supplying Artifact of each type, by type. Read as the person alone, one its own detail gate refuses supplies none.
  const supplying = new Map<string, string>();
  const admitted = own && options.admitsOutputs ? await options.admitsOutputs(presentOutputs.rows.map(row => row.id)) : null;
  for (const row of presentOutputs.rows) {
    if (supplying.has(row.artifact_type)) continue;
    if (admitted ? !admitted.has(row.id) : own && await artifactReadLevel(db, identity, row.id, { includeOversight: false }) === "deny") continue;
    supplying.set(row.artifact_type, row.id);
  }
  const presentOutputTypes = new Set([...supplying.keys()].sort());
  const view: TaskWorkViewResponse = {
    task: {
      id: task.id,
      project_id: task.project_id,
      title: task.title,
      status: task.status,
      definition_of_done: task.definition_of_done,
      required_outputs: declared,
      completed_at: dateIso(task.completed_at),
    },
    responsible: responsibleActorOf(task),
    completion: completionFrom(
      evaluationRow?.recommendation ?? null,
      evaluationRow !== undefined,
      declared.filter((token) => !presentOutputTypes.has(token)),
    ),
    evaluation: evaluationRow
      ? {
        id: evaluationRow.id,
        recommendation: evaluationRow.recommendation,
        summary: evaluationRow.summary,
        created_at: dateIso(evaluationRow.created_at)!,
      }
      : null,
    present_outputs: [...presentOutputTypes],
    links: links.rows.map((row) => ({
      entity_type: row.entity_type,
      entity_id: row.entity_id,
      role: row.role,
    })),
    events: events.rows.map((row) => ({
      id: row.id,
      event_kind: row.event_kind,
      occurred_at: dateIso(row.occurred_at)!,
      actor: row.actor_user_id
        ? { kind: "user" as const, id: row.actor_user_id, display_name: row.actor_user_name }
        : row.actor_agent_id
          ? { kind: "agent" as const, id: row.actor_agent_id, display_name: row.actor_agent_name }
          : { kind: null, id: null, display_name: row.actor_service },
      data_json: row.data_json ?? {},
    })),
    runs: runs.rows.map((row) => ({
      id: row.id,
      status: row.status,
      role: row.role,
      created_at: dateIso(row.created_at)!,
    })),
  };
  return {
    view,
    support: { evaluationRun: evaluationRow?.run_id ?? null, outputArtifacts: [...presentOutputTypes].map(type => supplying.get(type)!) },
  };
}
