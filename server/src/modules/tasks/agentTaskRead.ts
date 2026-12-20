import { runInheritedReadSql } from "../access/contentAccessSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { columnForTask, readProjectColumns } from "./boardColumns.js";
import { PgTaskRepository } from "./repository.js";

/** Enough for an Agent to find the Task meant without flooding the turn. */
const MAX_LISTED_TASKS = 50;

/**
 * One Project's Tasks as an Agent may address them: id first, then the state
 * a recommendation is grounded in. An id-only read left "what should I do
 * next?" answerable only by restating titles. The repository's Task read
 * predicate decides which Tasks this person sees, Project access included.
 */
export async function readProjectAgentTasks(
  db: Queryable, scope: { spaceId: string; userId: string; projectId: string }, input: { status?: string },
) {
  const page = await new PgTaskRepository(db).listTasks(scope, {
    boardId: null, projectFolderId: null, projectId: scope.projectId, status: input.status ?? null,
    assignedToMe: false, q: null, limit: MAX_LISTED_TASKS, offset: 0,
  });
  const layout = await readProjectColumns(db, scope.spaceId, scope.projectId);
  const tasks = page.items as Array<{
    id: string; title: string; status: string; column_id?: string | null; priority?: string | null;
    due_at?: string | null; due_date_only?: boolean; start_after?: string | null; blocked_reason?: string | null;
  }>;
  const reported = await reportedDone(db, scope, tasks.filter((task) => task.status !== "done" && task.status !== "cancelled").map((task) => task.id));
  return tasks.map((task) => ({
    task_id: task.id,
    title: task.title,
    status: task.status,
    column_key: columnForTask({ status: task.status, column_id: task.column_id ?? null }, layout.columns),
    priority: task.priority ?? null,
    due_at: task.due_at ?? null,
    due_date_only: task.due_date_only ?? false,
    start_after: task.start_after ?? null,
    blocked_reason: task.blocked_reason ?? null,
    // Still open although its last report says it is finished: complete it, ask for review, or say what is missing.
    ...(reported.has(task.id) ? { reported_done: true } : {}),
  }));
}

/** Open Tasks whose last readable account is a `done` report. An event of a Run this person cannot read is not used. */
async function reportedDone(db: Queryable, scope: { spaceId: string; userId: string }, taskIds: readonly string[]): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const rows = (await db.query<{ task_id: string; outcome: string | null }>(
    `SELECT DISTINCT ON (e.subject_id) e.subject_id AS task_id, e.data_json->>'outcome' AS outcome
       FROM project_work_events e
      WHERE e.space_id = $1 AND e.subject_type = 'task' AND e.subject_id = ANY($2::varchar[])
        AND e.event_kind = 'task.reported' AND e.data_json->>'change' IS NULL AND NOT e.data_json ? 'artifact_path'
        AND ${runInheritedReadSql("e.data_json->>'run_id'", "e.space_id", "$3")}
      ORDER BY e.subject_id, e.occurred_at DESC, e.created_at DESC`,
    [scope.spaceId, taskIds, scope.userId],
  )).rows;
  return new Set(rows.filter((row) => row.outcome === "done").map((row) => row.task_id));
}
