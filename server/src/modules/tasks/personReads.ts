import { loadConfig, type ServerConfig } from "../../config.js";
import { boolQuery, HttpError, optionalString, parsePage, requiredString, type Queryable } from "../routeUtils/common.js";
import { MODEL_NARROWED, modelBodyRows, namedOnly, optionalPointer, ownGated, ownGatedSummary, pathGated, pointerAt, personReadEntry, referenceOnly, servedThrough, type ModelReleased, type PersonReadInput, type ReadPointer } from "../systemActions/personReadEntry.js";
import { PgPlanRepository } from "../plans/repository.js";
import { planModel, withoutPlanOrigin } from "../plans/personReads.js";
import { getTaskWorkView, readTaskWorkView, type TaskWorkSupport } from "../projectWork/boardReadModel.js";
import { readableTaskInquiryLinks, taskInquiryLinkKey } from "../inquiry/taskLinkReleaseGate.js";
import { eventLinkedThreads, linkEventRecords, modelReadableEventIds, readDeliverableTaskHistory, readTaskHistory, taskHistoryLimit } from "../projectWork/taskHistory.js";
import { PgTaskRepository } from "./repository.js";
import { runModelGates, runModelPointers, runModelRow } from "../runs/runModelProjection.js";
import { annotateRunModelInputs } from "../runs/runModelClosure.js";
import { linkedProposalModel } from "../proposals/proposalModelProjection.js";
import { artifactModel } from "../artifacts/artifactModelProjection.js";
import { researchArtifactInputPins, researchPinsOf } from "../projectResearch/researchModelPins.js";

const deps = (db: Queryable) => new PgTaskRepository(db);
const page = (q: PersonReadInput["query"]) => { const { limit, offset } = parsePage(q); return [limit, offset] as const; };
const taskOf = (row: unknown) => pointerAt("task", row, "task_id");
const runOf = (row: unknown) => optionalPointer("run", row, "run_id");
const nested = (row: unknown, key: string) => (row as Record<string, unknown> | null)?.[key];
const rows = (value: unknown) => Array.isArray(value) ? value : [null];
/** The Task the path names, as the read resolved it (`requiredString` trims it). */
const taskParam = (input: PersonReadInput): ReadPointer | null => pointerAt("task", { id: input.params.taskId?.trim() });
/**
 * The Run a work event was recorded by: the event carries that Run's own words
 * (a `task.reported` summary is what the Agent wrote), released as its output and
 * through the Run's own read gate in full as the person alone (`ownGated`), pinned to
 * the Run's access revision and the person's grant generation on it — so a Run's
 * access revoked alone (a plain Run as much as a Room's) stops a continued context.
 * An event no Run recorded is the person's or Agent's account of the Task.
 */
const eventRun = (event: unknown) => optionalPointer("run", nested(event, "data_json"), "run_id").map(ownGated);
/**
 * What a work event carries: the Run that recorded it, if one did, and, named only, the objects it refers to by
 * id — the references the read checked readable (`reference_refs`, a linked Thread) and the evaluation a
 * settlement names. A report's free `refs` are its author's words, carried with its text. The work view and the
 * history show an event only while the reader reads each Task it refers to in full (`referenceReadableSql`): each is
 * one the row was served through at that level (`servedThrough`).
 */
const eventPointers = (event: unknown) => {
  const data = nested(event, "data_json");
  const refs = nested(data, "reference_refs");
  const referenced = (type: string, ref: unknown) => type === "task"
    ? servedThrough("full", namedOnly(pointerAt(type, ref))) : namedOnly(pointerAt(type, ref));
  return [
    ...eventRun(event),
    ...(refs === null || refs === undefined ? [] : Array.isArray(refs)
      ? refs.map(ref => { const type = nested(ref, "type"); return typeof type === "string" && type ? referenced(type, ref) : null; })
      : [null]),
    ...optionalPointer("task_evaluation", data, "task_evaluation_id").map(namedOnly),
  ];
};


/** An evaluation's evidence Artifacts, as the read returns them (already narrowed to readable ones). */
const evidenceOf = (row: unknown) => {
  const ids = (row as { evidence_artifact_ids?: unknown } | null)?.evidence_artifact_ids;
  if (ids === null || ids === undefined) return [];
  return Array.isArray(ids) ? ids.map(id => pointerAt("artifact", { id })) : [null];
};

/**
 * Marks a work view whose Task the person reads only through the Space's oversight: never the model's (`tasks.work`).
 * A symbol, like `MODEL_NARROWED`, so it is never serialized.
 */
const OVERSEEN_TASK: unique symbol = Symbol("model_task_overseen");

/**
 * What the model's copy of a work view rests on beyond its own rows (`TaskWorkSupport`, read as the person alone): kept
 * on the copy under a symbol, so it is pinned (`pointers`) but never serialized.
 */
const WORK_SUPPORT: unique symbol = Symbol("model_task_work_support");
/**
 * Beside a row on the model path alone: what each Research output Artifact it names rests on (`researchArtifactInputPins`),
 * by Artifact id — its keys are the Research outputs among them. A symbol: never serialized into the model's copy.
 */
const RESEARCH_PINS: unique symbol = Symbol("model_task_research_pins");
const researchPinsAt = (row: unknown) => (row as { [RESEARCH_PINS]?: ReadonlyMap<string, ReadPointer[] | null> } | null)?.[RESEARCH_PINS];
const researchPinsOfRow = (row: unknown, ids: readonly string[]) => {
  const pins = researchPinsAt(row);
  return pins ? researchPinsOf(pins, ids) : [];
};

/**
 * How a row gives an Artifact by its id alone (an evaluation's evidence, the Artifact supplying an output type): through
 * the Artifact's own detail gate as the person alone at summary level, never counted as read. A Research output carries
 * its Source lineage (`ownGatedSummary`): what it was formed from reaches this model only as far as its calls' inputs'
 * Sources release it, judged when given and on every continuation; any other is its path (`pathGated`).
 */
const citedArtifact = (research: boolean, id: string) => (research ? ownGatedSummary : pathGated)(pointerAt("artifact", { id }));

/**
 * Which of these Artifacts a row may give by id (`citedArtifact`), each judged as a row carrying it alone by the
 * delivery's own release (`released`: its gate as the person alone, its Source lineage to this model), so one kept is
 * never one that withholds its row and one left out leaves the rest of the row given; and the pins of each Research
 * output among them (`researchArtifactInputPins`) — one whose gate cannot be read is never kept. Without `released`
 * (no model release to judge by), none.
 */
async function releasableCited(
  db: Queryable, identity: { spaceId: string; userId: string }, ids: readonly string[], released?: ModelReleased,
): Promise<{ admitted: Set<string>; pins: Map<string, ReadPointer[] | null> }> {
  const pins = await researchArtifactInputPins(db, identity, ids);
  const judged = [...new Set(ids)].filter(id => pins.get(id) !== null);
  const verdicts = released ? await released(judged.map(id => [citedArtifact(pins.has(id), id)!])) : judged.map(() => false);
  return { admitted: new Set(judged.filter((_, index) => verdicts[index])), pins };
}

/**
 * The identities a work view gives, by part — what its copy is compared by (`MODEL_NARROWED`): two views of one Task
 * are the same only when each part gives the same objects, so a page refilled from older rows to the same length is
 * told apart from the card's.
 */
const workIdentity = (view: Record<string, unknown>) => JSON.stringify([
  rows(view.links).map(link => [nested(link, "entity_type"), nested(link, "entity_id"), nested(link, "role")]),
  rows(view.events).map(event => nested(event, "id")),
  rows(view.runs).map(run => nested(run, "id")),
  view.evaluation ?? null,
  [...rows(view.present_outputs)].sort(),
  view.completion ?? null,
]);

export const taskPersonReads = {
  mine: personReadEntry({
    id: "tasks.mine", resource: "task", limitQuery: true, url: "/api/v1/me/tasks", aliases: ["/api/v1/me/tasks/"], deps,
    modelSpaces: true,
    read: (repository, identity, { query: q, spaces }) => {
      const { limit, offset } = parsePage(q);
      return repository.listMyTasks(identity, { status: optionalString(q.status), limit, offset, ...(spaces && { spaces }) });
    },
  }),
  list: personReadEntry({
    id: "tasks.list", resource: "task", limitQuery: true, url: "/api/v1/tasks", aliases: ["/api/v1/tasks/"], deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listTasks(identity, {
        boardId: optionalString(q.board_id),
        projectFolderId: optionalString(q.project_folder_id),
        projectId: optionalString(q.project_id),
        status: optionalString(q.status),
        priority: optionalString(q.priority),
        riskLevel: optionalString(q.risk_level),
        taskType: optionalString(q.task_type),
        assignedToMe: boolQuery(q.assigned_to_me, false),
        q: optionalString(q.q),
        limit,
        offset,
      });
    },
  }),
  boards: personReadEntry({
    id: "boards.list", resource: "board", limitQuery: true, url: "/api/v1/boards", deps,
    read: (repository, identity, { query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listBoards(identity, {
        projectFolderId: optionalString(q.project_folder_id),
        projectId: optionalString(q.project_id),
        status: optionalString(q.status),
        limit,
        offset,
      });
    },
  }),
  board: personReadEntry({
    id: "boards.get", resource: "board", url: "/api/v1/boards/:boardId", deps,
    read: async (repository, identity, { params }) => {
      const board = await repository.getBoard(identity, params.boardId ?? "");
      if (!board) throw new HttpError(404, "Board not found");
      return board;
    },
  }),
  boardTasks: personReadEntry({
    id: "boards.tasks", resource: "task", limitQuery: true, url: "/api/v1/boards/:boardId/tasks", deps,
    read: (repository, identity, { params, query: q }) => {
      const { limit, offset } = parsePage(q);
      return repository.listBoardTasks(identity, params.boardId ?? "", limit, offset);
    },
  }),
  artifacts: personReadEntry({
    id: "tasks.artifacts", resource: "artifact", limitQuery: true, sourceGatedPage: true, url: "/api/v1/tasks/:taskId/artifacts", deps,
    // Each row is a link carrying the linked Artifact's title and type, and the Run and Proposal it came from.
    // A post-processing Artifact carries its writing Run read with its closure (`artifactModel`).
    ...artifactModel(row => row.artifact_id, row => [taskOf(row), pointerAt("artifact", row, "artifact_id"),
      ...optionalPointer("run", nested(row, "artifact"), "run_id"), ...optionalPointer("proposal", nested(row, "artifact"), "proposal_id")]),
    read: (repository, identity, { params, query: q }) => repository.listTaskArtifacts(identity, params.taskId ?? "", ...page(q)),
  }),
  proposals: personReadEntry({
    id: "tasks.proposals", resource: "proposal", limitQuery: true, url: "/api/v1/tasks/:taskId/proposals", deps,
    // Each row is a link carrying the Proposal and naming the Run that created it. The Proposal's title reaches the
    // model only as far as what it was derived from is released (`linkedProposalModel`, as `proposals.list`):
    // then the writing Run's output is among its carried inputs; otherwise the model receives the Proposal's
    // reviewed metadata alone, and the writing Run is named by reference (`referenceOnly`): in the ledger and the
    // notice, neither carried nor audited as content. The browser row is unchanged.
    modelBody: linkedProposalModel.modelBody, sourceGates: linkedProposalModel.sourceGates,
    modelWithoutBody: linkedProposalModel.modelWithoutBody, modelRow: linkedProposalModel.modelRow, reducesUnverifiable: true,
    pointers: row => [taskOf(row), pointerAt("proposal", row, "proposal_id"), ...linkedProposalModel.proposalPointers(row).slice(1),
      ...optionalPointer("run", nested(row, "proposal"), "created_by_run_id").map(referenceOnly)],
    read: (repository, identity, { params, query: q }) => repository.listTaskProposals(identity, params.taskId ?? "", ...page(q)),
  }),
  evaluations: personReadEntry({
    id: "tasks.evaluations", resource: "task_evaluation", limitQuery: true, sourceGatedPage: true, url: "/api/v1/tasks/:taskId/evaluations", deps,
    // An evaluation is readable through the Run that recorded it, when it has one, and names the Run evaluation it was
    // bridged from; its evidence Artifacts are those the reader can read. The browser's page, which the Space's oversight
    // may widen, is unchanged. The model's copy (as `tasks.work` gives an evaluation) is the person's alone. Its read
    // judges the Task as the person alone before any evaluation is queried (`PersonReadInput.model`): one read only
    // through the Space's oversight is refused as a Task never readable is — the same 404, whatever it holds, so neither
    // an empty page nor a continuation tells the model it exists. Each evaluation is then given only while they read the
    // Run it is of in full through that Run's own gate as themselves (`ownGated`: no oversight, pinned to the Run's access
    // revision and their grant generation there, so the Run's access revoked, reduced to summary or re-granted alone stops
    // a continued context), naming only the evidence Artifacts that pass their own detail gate as the person alone
    // (`artifactReadLevel` without oversight: the Artifact's ACL, Room, research and retrieval origins, Source-derived
    // origin and Source lineage — the gate each is then pinned through at summary level: its id alone is given) and,
    // for a Research output, while the Sources of what its calls read release it to this model (`citedArtifact`: its
    // lineage judged when given and on every continuation), each judged by the delivery's own release
    // (`releasableCited`). An evaluation whose Run they hold only at summary or through oversight is passed over by the
    // model's page (`sourceGatedPage`); one whose evidence was narrowed is kept and counted on the receipt
    // (`MODEL_NARROWED`).
    modelBody: async (db, identity, body, _input, released) => {
      const evaluations = modelBodyRows(body);
      if (!evaluations?.length) return body;
      const cited = [...new Set(evaluations.flatMap(row => {
        const ids = nested(row, "evidence_artifact_ids");
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && !!id) : [];
      }))];
      const { admitted, pins } = await releasableCited(db, identity, cited, released);
      evaluations.forEach((row, index) => {
        if (!row || typeof row !== "object") return;
        const ids = nested(row, "evidence_artifact_ids");
        if (!Array.isArray(ids)) return;
        // Only a well-formed id the release refuses is left out: a malformed one stays, so the row cannot be attributed.
        const given = ids.filter(id => typeof id !== "string" || !id || admitted.has(id));
        evaluations[index] = { ...row, ...(given.length !== ids.length && { evidence_artifact_ids: given, [MODEL_NARROWED]: true }), [RESEARCH_PINS]: pins };
      });
      return body;
    },
    modelNarrowed: row => !!row && typeof row === "object" && MODEL_NARROWED in row,
    // Each evidence Artifact as `citedArtifact` gives it, a Research output with what it rests on named beside it.
    pointers: row => {
      const evidence = evidenceOf(row);
      const pins = researchPinsAt(row);
      const research = researchPinsOfRow(row, evidence.flatMap(pointer => pointer ? [pointer.id] : []));
      return research && [taskOf(row), pointerAt("task_evaluation", row), ...runOf(row).map(ownGated),
        ...optionalPointer("run_evaluation", row, "run_evaluation_id"),
        ...evidence.map(pointer => pointer && citedArtifact(!!pins?.has(pointer.id), pointer.id)), ...research];
    },
    read: (repository, identity, { params, query: q, model }) =>
      repository.listTaskEvaluations(identity, params.taskId ?? "", ...page(q), { ownRight: !!model }),
  }),
  runs: personReadEntry({
    id: "tasks.runs", resource: "run", limitQuery: true, sourceGatedPage: true, url: "/api/v1/tasks/:taskId/runs", deps,
    // Each row is the Task's link and the Run. The model receives the Run as `runModelRow` (never its contract
    // snapshot, instruction or prompt), with its own text (output, error) released as the Run's other output is
    // and as every input it was derived from is (`runModelPointers`). The link only names the Task, through which the
    // read served the row at any level (`servedThrough`).
    modelBody: async (db, identity, body) => {
      await annotateRunModelInputs(db, identity, (modelBodyRows(body) ?? []).map(row => nested(row, "run")));
      return body;
    },
    pointers: row => [servedThrough("summary", namedOnly(pointerAt("task", nested(row, "link"), "task_id"))), ...runModelPointers(nested(row, "run"))],
    sourceGates: row => runModelGates(nested(row, "run")),
    modelRow: row => ({ ...row as Record<string, unknown>, run: runModelRow(nested(row, "run")) }),
    read: (repository, identity, { params, query: q }) => repository.listTaskRuns(identity, params.taskId ?? "", ...page(q)),
  }),
  plan: personReadEntry({
    id: "tasks.plan", resource: "plan", url: "/api/v1/tasks/:taskId/plan",
    deps: (db: Queryable, config?: ServerConfig) => new PgPlanRepository(db, config ?? loadConfig({})),
    // The Plan; its current version's nodes are its planning Run's output, and its name and description the
    // output of the Run that planned its first version, each given only as that Run itself would be (`planModel`,
    // shared with `plans.get`). The origin Run's id is the attribution's alone: the browser, the card and the model
    // receive the Plan without it.
    ...planModel,
    read: (plans, identity, { params }) => plans.getPlanForTask(identity, params.taskId ?? "", { attribution: true }),
    browserBody: withoutPlanOrigin,
  }),
  work: personReadEntry({
    id: "tasks.work", resource: "task", url: "/api/v1/tasks/:taskId/work",
    deps: (db: Queryable) => db,
    // The model's copy is the view read again as the person alone (`readTaskWorkView` without oversight): the Task, its
    // latest execution Run's evaluation, its Runs, its present outputs and its recent events — each Run, evaluation,
    // output and event the browser's view shows only through the Space's oversight is the card's, never the model's —
    // and the completion judged from exactly those. A Task the person reads only through oversight is withheld whole
    // (`modelRowWithheld`). Each Inquiry Thread the Task is linked to is a Task–Inquiry link: the model is given only
    // those the person reads whole as the link reads serve them (`readableTaskInquiryLinks`: no oversight, both ends in
    // full) — the browser's view, which oversight may widen, keeps every one — each released, pinned and announced as a
    // link read's row is. Each recent event is given only while the person reads its recording Run and every reference
    // it names alone, and an event naming a Thread (a `task.entity_linked`, or any event referring to one) tells that
    // link: it is given only while its link is current — its own record, for a link event — and read whole, and is then
    // pinned and announced as that link (`eventLinkedThreads`, `taskInquiryLinks`). What the model's copy leaves out of
    // the card is marked for the receipt alone (`MODEL_NARROWED`); the person's card keeps the browser's view.
    modelBody: async (db, identity, body, _input, released) => {
      const view = body as { task?: { id?: unknown } } & Record<string, unknown> | null;
      const task = typeof view?.task?.id === "string" ? view.task.id : null;
      if (!task || !Array.isArray(view!.links) || !Array.isArray(view!.events) || !Array.isArray(view!.runs)) return body;
      // An output counts only while the release would give the Artifact supplying it as this view names it
      // (`releasableCited`): one it refuses supplies no type, and the completion is judged without it.
      let pins = new Map<string, ReadPointer[] | null>();
      const admitsOutputs = async (ids: readonly string[]) => {
        const judged = await releasableCited(db, identity, ids, released);
        pins = judged.pins;
        return judged.admitted;
      };
      const read = await readTaskWorkView(db, identity, task, { includeOversight: false, admitsOutputs }).catch((error: unknown) => {
        if (error instanceof HttpError && error.statusCode === 404) return null;
        throw error;
      });
      if (!read) return { ...view, [OVERSEEN_TASK]: true };
      const { view: own, support } = read;
      const threads = own.links.flatMap(link => link.entity_type === "inquiry_thread" ? [link.entity_id] : []);
      const readable = await modelReadableEventIds(db, identity, task, own.events.map(event => event.id));
      const named = own.events.map(event => readable.has(event.id) ? eventLinkedThreads(event) : null);
      const whole = await readableTaskInquiryLinks(db, identity.spaceId, identity.userId,
        [...new Set([...threads, ...named.flatMap(found => found ?? [])])].map(thread => ({ task, thread })));
      const links = own.links.filter(link => link.entity_type !== "inquiry_thread" || whole.has(taskInquiryLinkKey({ task, thread: link.entity_id })));
      const events = own.events.filter((_, index) => named[index]?.every(thread => whole.has(taskInquiryLinkKey({ task, thread }))) ?? false);
      const given = { ...own, links, events };
      const narrowed = workIdentity(given) !== workIdentity(view!);
      return { ...given, [WORK_SUPPORT]: support, [RESEARCH_PINS]: pins, ...(narrowed && { [MODEL_NARROWED]: true }) };
    },
    modelRowWithheld: row => !!row && typeof row === "object" && OVERSEEN_TASK in row ? "unverifiable_source" : null,
    modelNarrowed: row => !!row && typeof row === "object" && MODEL_NARROWED in row,
    // The links the model's copy carries: those it lists and those its events name, each judged whole above.
    taskInquiryLinks: row => {
      const task = nested(nested(row, "task"), "id");
      if (typeof task !== "string" || !task) return null;
      const listed = rows(nested(row, "links")).filter(link => nested(link, "entity_type") === "inquiry_thread").map(link => nested(link, "entity_id"));
      if (!listed.every(thread => typeof thread === "string" && thread)) return null;
      const told = nested(row, "events") === undefined ? [] : rows(nested(row, "events")).map(eventLinkedThreads);
      if (told.includes(null)) return null;
      return [...new Set([...listed as string[], ...told.flat() as string[]])].map(thread => ({ task, thread }));
    },
    // The Task and its latest evaluation; each recent event's Run when one recorded it. What the copy rests on is
    // pinned through each object's own gate with the person's generation there, so that object's access changed alone
    // stops a continued context: the Run its evaluation is of, in full (`ownGated`: what was said of its work) — the
    // evaluation and the completion judged from it rest on that Run — and the Artifact supplying each present output
    // type, at summary level as `citedArtifact` gives it (its type alone is given, nothing of its body; a Research
    // output with its Source lineage and what it rests on named beside it). Its Runs (status and role only) are pinned
    // at summary level through their own gate (`pathGated`), and its linked objects are named.
    pointers: row => {
      const support = (row as { [WORK_SUPPORT]?: TaskWorkSupport } | null)?.[WORK_SUPPORT];
      // The model's copy always carries its support (`modelBody`); a work view without it cannot be pinned.
      if (!support) return null;
      if (nested(row, "evaluation") !== null && !support.evaluationRun) return null;
      if (rows(nested(row, "present_outputs")).length !== support.outputArtifacts.length) return null;
      // Each Research output among them with what it rests on (`researchArtifactInputPins`), each pinned to its generation.
      const research = researchPinsOfRow(row, support.outputArtifacts);
      if (!research) return null;
      return [
        pointerAt("task", nested(row, "task")),
        ...optionalPointer("task_evaluation", nested(row, "evaluation"), "id"),
        ...(nested(row, "evaluation") === null ? [] : [ownGated(pointerAt("run", { id: support.evaluationRun }))]),
        ...support.outputArtifacts.map(id => citedArtifact(!!researchPinsAt(row)?.has(id), id)),
        ...rows(nested(row, "events")).flatMap(eventPointers),
        ...rows(nested(row, "runs")).map(run => pathGated(pointerAt("run", run))),
        ...rows(nested(row, "links")).map(link => {
          const type = nested(link, "entity_type");
          return typeof type === "string" && type ? namedOnly(pointerAt(type, link, "entity_id")) : null;
        }),
        ...research,
      ];
    },
    read: (db, identity, { params }) => getTaskWorkView(db, identity, requiredString(params.taskId, "task_id")),
  }),
  workHistory: personReadEntry({
    id: "tasks.work_history", resource: "task", limitQuery: true, url: "/api/v1/tasks/:taskId/work-history",
    deps: (db: Queryable) => db,
    // An event of the Task the path names — served only while the reader reads that Task in full (`servedThrough`) —
    // the Run that recorded it and what it names (`eventPointers`).
    pointers: (row, input) => [servedThrough("full", taskParam(input)), ...eventPointers(row)],
    // An event naming an Inquiry Thread tells the Task's link to it: given, pinned and announced only as that whole
    // link (`taskInquiryLinks`), and only while it is current (`readDeliverableTaskHistory`'s `linkEventCurrentSql`).
    taskInquiryLinks: (row, input) => {
      const task = input.params.taskId?.trim();
      const threads = eventLinkedThreads(row);
      return task && threads ? threads.map(thread => ({ task, thread })) : null;
    },
    // A link event records its link and nothing else: a member notice announces it only as that whole link.
    linkOnly: row => nested(row, "event_kind") === "task.entity_linked" && nested(nested(row, "data_json"), "entity_type") === "inquiry_thread",
    // The link record each link event records (its idempotency key), while it still links the Task to that Thread.
    linkOnlyRecords: async (db, spaceId, input, rows) => {
      const task = input.params.taskId?.trim() ?? "";
      const ids = rows.map(row => nested(row, "id"));
      const records = await linkEventRecords(db, spaceId, task, ids.filter((id): id is string => typeof id === "string"));
      return ids.map(id => typeof id === "string" ? records.get(id) ?? null : null);
    },
    read: (db, identity, { params, query: q }) => readTaskHistory(db, identity, requiredString(params.taskId, "task_id"),
      optionalString(q.before_seq) ?? undefined, taskHistoryLimit(optionalString(q.limit) ?? undefined)),
    // The model's page: only events it may receive, each judged with the pointers its final release judges
    // (`readDeliverableTaskHistory`, in bounded batches); its cursor names a delivered event and is offered only
    // while a deliverable one is older, and its withheld count covers the browser's page alone.
    modelPage: (db, identity, input, releasable) => readDeliverableTaskHistory(db, identity,
      requiredString(input.params.taskId, "task_id"), optionalString(input.query.before_seq) ?? undefined,
      taskHistoryLimit(optionalString(input.query.limit) ?? undefined), releasable),
  }),
  get: personReadEntry({
    id: "tasks.get", resource: "task", url: "/api/v1/tasks/:taskId", deps, recordsReads: true,
    read: async (repository, identity, { params, redisplay }) => {
      const task = redisplay
        ? await repository.findReadableTask(identity, params.taskId ?? "")
        : await repository.getTask(identity, params.taskId ?? "");
      if (!task) throw new HttpError(404, "Task not found");
      return task;
    },
  }),
};
