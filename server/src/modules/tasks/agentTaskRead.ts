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
  return (page.items as Array<{
    id: string; title: string; status: string; column_id?: string | null; priority?: string | null;
    due_at?: string | null; due_date_only?: boolean; start_after?: string | null; blocked_reason?: string | null;
  }>).map((task) => ({
    task_id: task.id,
    title: task.title,
    status: task.status,
    column_key: columnForTask({ status: task.status, column_id: task.column_id ?? null }, layout.columns),
    priority: task.priority ?? null,
    due_at: task.due_at ?? null,
    due_date_only: task.due_date_only ?? false,
    start_after: task.start_after ?? null,
    blocked_reason: task.blocked_reason ?? null,
  }));
}
