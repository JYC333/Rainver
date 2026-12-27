import { intQuery, optionalString, requiredString, type Queryable } from "../routeUtils/common.js";
import { optionalPointer, ownGatedSummary, personReadEntry, pointerAt, pointersOf, projectParam, servedThrough, type ReadPointer } from "../systemActions/personReadEntry.js";
import { InquiryThreadService } from "./threadService.js";
import { InquiryIterationService } from "./iterationService.js";
import { InquiryProblemEngineService } from "./problemEngineService.js";
import { InquiryTaskAssociationService, TASK_THREAD_PAGE } from "./taskAssociations.js";
import { assertProjectReadable, canWriteProject } from "../projects/access.js";
import { listWorkspaceThreads, WORKSPACE_THREAD_PAGE } from "./workspaceThreads.js";
import { optionalObject } from "../routeUtils/values.js";

const iterations = (db: Queryable) => new InquiryIterationService(db);
const project = (params: Record<string, string | undefined>) => requiredString(params.projectId, "project_id");
const thread = (params: Record<string, string | undefined>) => requiredString(params.threadId, "thread_id");

const deps = (db: Queryable) => new InquiryThreadService(db);

/** A Thread is a `space_objects` subtype: its canonical key is `space_object`. */
const threadOf = (row: unknown, key = "id") => pointerAt("inquiry_thread", row, key);
/** A row of one Thread's history: the Thread it belongs to and the row itself. */
/** The Task–Inquiry Thread link a row is, by the Task and Thread ids its path and row name; null when one is missing. */
const linkOf = (task: unknown, thread: unknown) => typeof task === "string" && task.trim() && typeof thread === "string" && thread.trim()
  ? { task: task.trim(), thread: thread.trim() } : null;
const threadRow = (type: string) => (row: unknown): Array<ReadPointer | null> => [threadOf(row, "thread_id"), pointerAt(type, row)];
const threads = "/api/v1/projects/:projectId/inquiry/threads";

/**
 * What a problem summary delivers beyond its Thread: the step in focus and
 * the closeout the round started from, whether or not they are on this page.
 * A summary without its round start cannot be attributed.
 */
function summaryPointers(summary: unknown, threadId: ReadPointer | null): Array<ReadPointer | null> {
  const value = optionalObject(summary);
  if (!value) return [];
  const start = optionalObject(value.round_start_ref);
  const focus = optionalObject(value.current_focus);
  return [
    start?.kind === "round_closeout" ? pointerAt("inquiry_round_closeout", start) : start?.kind === "thread" ? threadId : null,
    ...(focus ? [pointerAt("inquiry_step", focus, "step_id")] : []),
  ];
}

/** The kinds a problem reference may name (`ProblemReferenceSchema`), each under its canonical key. */
const REFERENCE_KINDS = new Set(["note", "inquiry_thread", "task", "artifact"]);

/**
 * The objects each row of `key` names in its references, as the projection
 * returns them (only when every reference was readable to the reader): a
 * step's `context_refs` (`{ ref: { type, id } }`) or a closeout's
 * `input_refs` (`{ type, id }`). A reference of another kind cannot be
 * attributed.
 */
function referencePointers(row: unknown, key: "steps" | "closeouts"): Array<ReadPointer | null> {
  const items = optionalObject(row)?.[key];
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const refs = optionalObject(item)?.[key === "steps" ? "context_refs" : "input_refs"];
    if (refs === undefined || refs === null) return [];
    if (!Array.isArray(refs)) return [null];
    return refs.map(entry => {
      const ref = key === "steps" ? optionalObject(optionalObject(entry)?.ref) : optionalObject(entry);
      return ref && typeof ref.type === "string" && REFERENCE_KINDS.has(ref.type) ? pointerAt(ref.type, ref) : null;
    });
  });
}

/** The objects an Iteration's own `input_refs_json` names (`{ type, id }`); a reference of another kind cannot be attributed. */
function iterationReferences(row: unknown): Array<ReadPointer | null> {
  const refs = optionalObject(row)?.input_refs_json;
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) return [null];
  return refs.map(entry => {
    const ref = optionalObject(entry);
    return ref && typeof ref.type === "string" && REFERENCE_KINDS.has(ref.type) ? pointerAt(ref.type, ref) : null;
  });
}

/**
 * What a step or closeout names besides itself and its Thread: the Iteration
 * its round closed into and, for a step, the object it produced (a loose
 * `target_ref_kind` / `target_ref_id`, keyed by its kind). An id with no kind
 * cannot be attributed.
 */
function stepLinks(item: unknown): Array<ReadPointer | null> {
  const value = optionalObject(item);
  const kind = typeof value?.target_ref_kind === "string" && value.target_ref_kind ? value.target_ref_kind : null;
  return [
    ...optionalPointer("inquiry_iteration", value, "iteration_id"),
    ...(kind ? optionalPointer(kind, value, "target_ref_id") : value?.target_ref_id ? [null] : []),
  ];
}
const linksOf = (row: unknown, key: "steps" | "closeouts") => {
  const items = optionalObject(row)?.[key];
  return Array.isArray(items) ? items.flatMap(stepLinks) : [];
};
/** One step row of a Thread's history: the Thread, the step and what it names. */
const stepRow = (row: unknown) => [...threadRow("inquiry_step")(row), ...stepLinks(row)];

export const inquiryPersonReads = {
  threads: personReadEntry({
    id: "inquiry.threads.list", resource: "inquiry_thread", url: threads, deps,
    read: (service, identity, { params }) => service.listThreads(identity, requiredString(params.projectId, "project_id")),
  }),
  thread: personReadEntry({
    id: "inquiry.threads.get", resource: "inquiry_thread", url: `${threads}/:threadId`, deps,
    // The Thread, each relation and the Threads it joins, each Note link and
    // its Note, the Decision Cases derived from it, and its problem summary's
    // focus step and round start.
    pointers: row => [
      threadOf(row),
      ...pointersOf("object_relation", row, "relations"),
      ...pointersOf("inquiry_thread", row, "relations", "from_thread_id"),
      ...pointersOf("inquiry_thread", row, "relations", "to_thread_id"),
      ...pointersOf("object_relation", row, "note_links"),
      ...pointersOf("note", row, "note_links", "note_object_id"),
      ...pointersOf("decision_case", row, "decision_cases"),
      ...summaryPointers(optionalObject(row)?.problem_summary, threadOf(row)),
    ],
    read: (service, identity, { params }) => service.getThread(
      identity, requiredString(params.projectId, "project_id"), requiredString(params.threadId, "thread_id"),
    ),
  }),
  problem: personReadEntry({
    id: "inquiry.threads.problem", resource: "inquiry_thread", url: `${threads}/:threadId/problem`,
    // The Thread, each recorded step and each round closeout on this page,
    // the objects their references name, the Iteration each closed into and
    // what each step produced, and the focus step and round start its summary
    // names off the page.
    pointers: row => [
      threadOf(row, "thread_id"), ...pointersOf("inquiry_step", row, "steps"), ...pointersOf("inquiry_round_closeout", row, "closeouts"),
      ...referencePointers(row, "steps"), ...referencePointers(row, "closeouts"),
      ...linksOf(row, "steps"), ...linksOf(row, "closeouts"),
      ...summaryPointers(row, threadOf(row, "thread_id")),
    ],
    limitQuery: true, pagedArrays: ["steps", "closeouts"], pagedKeepsNewest: true,
    deps: (db: Queryable) => new InquiryProblemEngineService(db),
    read: (service, identity, { params, query: q }) => service.projection(identity, project(params), thread(params), {
      limit: intQuery(q.limit, 50) ?? 50,
      before_step: q.before_step ? Number(q.before_step) : undefined,
      before_closeout: q.before_closeout ? Number(q.before_closeout) : undefined,
    }),
  }),
  iterations: personReadEntry({
    id: "inquiry.threads.iterations", resource: "inquiry_iteration", url: `${threads}/:threadId/iterations`, deps: iterations,
    // The Iteration, its Thread, the Run that recorded it, when one did, and each object its references name
    // (given only when every one was readable to the reader, `listIterations`).
    pointers: row => [...threadRow("inquiry_iteration")(row), ...optionalPointer("run", row, "created_by_run_id"), ...iterationReferences(row)],
    read: (service, identity, { params }) => service.listIterations(identity, project(params), thread(params)),
  }),
  revisions: personReadEntry({
    id: "inquiry.threads.revisions", resource: "inquiry_revision", url: `${threads}/:threadId/revisions`, deps: iterations,
    pointers: threadRow("inquiry_revision"),
    read: (service, identity, { params }) => service.listRevisions(identity, project(params), thread(params)),
  }),
  steps: personReadEntry({
    id: "inquiry.threads.steps", resource: "inquiry_step", url: `${threads}/:threadId/steps`, deps: iterations,
    pointers: stepRow,
    read: (service, identity, { params }) => service.listSteps(identity, project(params), thread(params)),
  }),
  workEvents: personReadEntry({
    id: "inquiry.threads.work_events", resource: "inquiry_work_event", url: `${threads}/:threadId/work-events`, deps: iterations,
    pointers: threadRow("inquiry_work_event"),
    read: (service, identity, { params }) => service.listWorkEvents(identity, project(params), thread(params)),
  }),
  openSteps: personReadEntry({
    id: "inquiry.open_steps", resource: "inquiry_step", url: "/api/v1/projects/:projectId/inquiry/open-steps", deps: iterations,
    pointers: stepRow,
    read: (service, identity, { params }) => service.listOpenProjectSteps(identity, project(params)),
  }),
  taskThreads: personReadEntry({
    id: "tasks.inquiry_threads", resource: "inquiry_thread", url: "/api/v1/tasks/:taskId/inquiry-threads",
    // A page too large for the model is offered again at a smaller `limit`, continued by its cursor.
    limitQuery: true,
    // The model's page is chosen from the rows it may receive, continued from the last of them (`modelCursor`).
    modelCursor: { query: "after_thread_id" },
    deps: (db: Queryable) => new InquiryTaskAssociationService(db),
    // Each row is a link: the Task by its path, served only to a reader of it in full, and the Thread it joins.
    pointers: (row, input) => [servedThrough("full", input.params.taskId?.trim() ? { resource_type: "task", id: input.params.taskId.trim() } : null), threadOf(row)],
    taskInquiryLink: (row, input) => linkOf(input.params.taskId, (row as { id?: unknown } | null)?.id),
    read: (service, identity, { params, query: q }) => service.threads(
      identity, requiredString(params.taskId, "task_id"), optionalString(q.after_thread_id) ?? undefined,
      intQuery(q.limit, TASK_THREAD_PAGE) ?? Number.NaN,
    ),
  }),
  focus: personReadEntry({
    id: "inquiry.focus", resource: "inquiry_thread", url: "/api/v1/projects/:projectId/inquiry/focus", deps,
    // The Project whose focus limit this is and each focus Thread.
    pointers: (row, input) => [projectParam(input), ...pointersOf("inquiry_thread", row, "personal_focus")],
    read: async (service, identity, { params }) => {
      const [personal, limit] = await Promise.all([
        service.listPersonalFocus(identity, project(params)),
        service.getSharedFocusWipLimit(identity, project(params)),
      ]);
      return { personal_focus: personal, shared_focus_wip_limit: limit };
    },
  }),
  threadTasks: personReadEntry({
    id: "inquiry.threads.tasks", resource: "task", url: `${threads}/:threadId/tasks`,
    // A page too large for the model is offered again at a smaller `limit`, continued by its cursor.
    limitQuery: true,
    // The model's page is chosen from the rows it may receive, continued from the last of them (`modelCursor`).
    modelCursor: { query: "after_task_id" },
    deps: (db: Queryable) => new InquiryTaskAssociationService(db),
    // Each row is a link: the Thread by its path (readable with its content, `tasks`) and the Task it joins, served only
    // to a reader of it in full.
    pointers: (row, input) => [input.params.threadId?.trim() ? threadOf({ id: input.params.threadId.trim() }) : null, servedThrough("full", pointerAt("task", row))],
    taskInquiryLink: (row, input) => linkOf((row as { id?: unknown } | null)?.id, input.params.threadId),
    read: (service, identity, { params, query: q }) => service.tasks(
      identity, project(params), thread(params), optionalString(q.after_task_id) ?? undefined,
      intQuery(q.limit, TASK_THREAD_PAGE) ?? Number.NaN,
    ),
  }),
  /**
   * A linked Task's result for one Thread: the Task's status and the Artifacts linked to it that the reader may read
   * (`referenceReadableSql`), each by its id and link role alone. Attributed to the Thread and the Task its path names
   * and each Artifact; an Artifact is given at summary level through its own formal gate (`ownGatedSummary`: never
   * counted as read, its Source lineage judged, its delivery pinned to the reader's ACL and generation on it, so a
   * revocation — and a re-grant after it — stops a continued context). The model's copy keeps each Artifact the release
   * admits, judged one by one (`modelPage`), so one withheld reference neither hides the Task's status nor the other
   * references; it is counted as withheld. It never says whether more references follow (the browser's
   * `artifacts_truncated` is not copied): no reference after the page is judged, delivered or pinned for it.
   */
  threadTaskResult: personReadEntry({
    id: "inquiry.threads.tasks.result", resource: "task", url: `${threads}/:threadId/tasks/:taskId/result`,
    deps: (db: Queryable) => new InquiryTaskAssociationService(db),
    pointers: (row, input) => [
      input.params.threadId?.trim() ? threadOf({ id: input.params.threadId.trim() }) : null,
      servedThrough("full", pointerAt("task", row, "task_id")), ...pointersOf("artifact", row, "artifacts").map(ownGatedSummary),
    ],
    taskInquiryLink: (row, input) => linkOf((row as { task_id?: unknown } | null)?.task_id, input.params.threadId),
    read: (service, identity, { params }) => service.result(identity, project(params), thread(params), requiredString(params.taskId, "task_id")),
    modelPage: async (service, identity, { params }, releasable) => {
      const { artifacts_truncated: _truncated, ...body } = await service.result(identity, project(params), thread(params), requiredString(params.taskId, "task_id"));
      // Each reference judged as the result naming it alone: the Thread, the Task and that Artifact.
      const admitted = await releasable(body.artifacts.map(artifact => ({ ...body, artifacts: [artifact] })));
      const artifacts = body.artifacts.filter((_, index) => admitted[index]);
      return { page: { ...body, artifacts }, skipped: body.artifacts.length - artifacts.length };
    },
  }),
  /**
   * A Project's problem work list: the Threads the reader may read, each statement and, where they may read its
   * content, its current judgment. Paged by Thread id; a page too large for the model is offered again at a smaller
   * `limit`, continued by its cursor.
   */
  workspaceThreads: personReadEntry({
    id: "inquiry.workspace_threads", resource: "inquiry_thread", url: "/api/v1/projects/:projectId/inquiry/workspace-threads",
    limitQuery: true,
    // The model's page is chosen from the rows it may receive, continued from the last of them (`modelCursor`).
    modelCursor: { query: "after_thread_id" },
    deps: (db: Queryable) => db,
    // Each row is a Thread of the Project its path names.
    pointers: (row, input) => [projectParam(input), threadOf(row)],
    read: (db, identity, { params, query: q }) => listWorkspaceThreads(db, identity, project(params), {
      status: q.status, after: q.after_thread_id, q: q.q, limit: intQuery(q.limit, WORKSPACE_THREAD_PAGE) ?? Number.NaN,
    }),
  }),
  /**
   * Whether the person may change a Project's problem work (`can_write`): their own access to a Project they read — an
   * active Project they can write — and nothing of its content. Attributed to the Project its path names.
   */
  workspaceAccess: personReadEntry({
    id: "inquiry.workspace_access", resource: "project", url: "/api/v1/projects/:projectId/inquiry/workspace-access",
    deps: (db: Queryable) => db,
    pointers: (_row, input) => [projectParam(input)],
    read: async (db, identity, { params }) => {
      const projectId = project(params);
      await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
      const active = (await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 AND status='active'", [projectId, identity.spaceId])).rowCount === 1;
      return { can_write: active && await canWriteProject(db, identity.spaceId, projectId, identity.userId) };
    },
  }),
};
