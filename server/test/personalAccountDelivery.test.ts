import { describe, expect, it } from "vitest";
import type { PersonalAccountReadResult } from "@rainver/protocol";
import { entryDelivery, MAX_MODEL_RESULT_CHARS, type SourceGate, type SourceRelease } from "../src/modules/agents/personalAccountDelivery.js";
import type { Queryable } from "../src/modules/routeUtils/common.js";
import { personReads } from "../src/modules/systemActions/personReads.js";
import { rowPointers } from "../src/modules/systemActions/personReadEntry.js";
import { runDirectInputs, runModelGates, runModelPointers, runModelRow } from "../src/modules/runs/runModelProjection.js";
import { egressGroup } from "../src/modules/crossSpaceRetrieval/egressNotificationPointers.js";

// What of a Space-confined read reaches the model: every released row must
// carry the pointers its entry reads from the route's body, and a nested page
// that is too large is offered a smaller `limit`. Space reads touch no database.
type Entry = Extract<PersonalAccountReadResult, { kind: "entry" }>;
const db = {} as Queryable;
const open: SourceGate = async spaces => new Map(spaces.map(space => [space, null]));
/** No Source connection withholds anything: the Source half is covered on real PostgreSQL (`personReadsDb`). */
const sourced: SourceRelease = async rows => rows.map(() => null);
const TEAM = "team-space";
const entry = (read: Entry["read"], result: unknown, params: Record<string, string> = {}, query: Record<string, string> = {}): Entry =>
  ({ kind: "entry", read, space_id: TEAM, params, query, result }) as Entry;

describe("personal Assistant entry delivery", () => {
  it("releases a board with its Project and every card's Task, and the pulse view by its path", async () => {
    const board = await entryDelivery(db, "owner", entry("projects.board", {
      project: { id: "p1", name: "Launch" }, columns: [], cards: [{ id: "t1", title: "Ship" }, { id: "t2", title: "Review" }],
    }, { projectId: "p1" }), open, sourced);
    expect(board).toMatchObject({ delivered: true, count: 1 });
    expect(board.delivered && board.sources.get(TEAM)).toEqual([
      { resource_type: "project", id: "p1" }, { resource_type: "task", id: "t1" }, { resource_type: "task", id: "t2" },
    ]);
    const pulse = await entryDelivery(db, "owner", entry("projects.board", { cards: [{ id: "t2" }] }, { projectId: "p1" }, { view: "pulse" }), open, sourced);
    expect(pulse.delivered && pulse.sources.get(TEAM)).toEqual([{ resource_type: "project", id: "p1" }, { resource_type: "task", id: "t2" }]);
  });

  it("keys Inquiry Threads and Decision Cases canonically, as `space_object`", async () => {
    const detail = await entryDelivery(db, "owner", entry("inquiry.threads.get", {
      id: "th1", statement: "Which week?", relations: [{ id: "r1", from_thread_id: "th1", to_thread_id: "th2", relation_kind: "depends_on" }],
      note_links: [{ id: "r2", note_object_id: "n1" }], decision_cases: [{ id: "d1", title: "Pick a week" }],
      problem_summary: { round_start_ref: { kind: "round_closeout", id: "c9" }, current_focus: { step_id: "s9", stage: "verify" } },
    }, { projectId: "p1", threadId: "th1" }), open, sourced);
    // The relation and Note link rows themselves, and the summary's focus step and round start.
    expect(detail.delivered && detail.sources.get(TEAM)).toEqual([
      { resource_type: "space_object", id: "th1" }, { resource_type: "object_relation", id: "r1" },
      { resource_type: "space_object", id: "th1" }, { resource_type: "space_object", id: "th2" },
      { resource_type: "object_relation", id: "r2" }, { resource_type: "space_object", id: "n1" },
      { resource_type: "space_object", id: "d1" }, { resource_type: "inquiry_round_closeout", id: "c9" },
      { resource_type: "inquiry_step", id: "s9" },
    ]);
    const unlinked = await entryDelivery(db, "owner", entry("inquiry.threads.get", {
      id: "th1", relations: [{ from_thread_id: "th1", to_thread_id: "th2" }], note_links: [], decision_cases: [], problem_summary: null,
    }, { projectId: "p1", threadId: "th1" }), open, sourced);
    expect(unlinked, "a relation without its own id cannot be attributed").toEqual({ delivered: false, reason: "unverifiable_source" });
    const overview = await entryDelivery(db, "owner", entry("projects.overview", {
      project: { id: "p1" }, brief: null, attention: [{ source_type: "decision_case", source_id: "d1" }, { source_type: "task", source_id: "t1" }],
      in_progress: [{ id: "op1" }],
    }, { projectId: "p1" }), open, sourced);
    expect(overview.delivered && overview.sources.get(TEAM)).toEqual([
      { resource_type: "project", id: "p1" }, { resource_type: "space_object", id: "d1" },
      { resource_type: "task", id: "t1" }, { resource_type: "project_operation", id: "op1" },
    ]);
  });

  it("attributes the objects an attention item carries besides its source: a merge's Task, a candidate's Thread", async () => {
    const overview = await entryDelivery(db, "owner", entry("projects.overview", {
      project: { id: "p1" }, brief: null, in_progress: [], attention: [
        { source_type: "task_merge", source_id: "m1", title: "Ship", subject_refs: [{ resource_type: "task", id: "t1" }] },
        { source_type: "inquiry_candidate", source_id: "k1", title: "Contradiction", subject_refs: [{ resource_type: "inquiry_thread", id: "th1" }] },
      ],
    }, { projectId: " p1 " }), open, sourced);
    expect(overview.delivered && overview.sources.get(TEAM)).toEqual([
      { resource_type: "project", id: "p1" }, { resource_type: "task_merge", id: "m1" }, { resource_type: "task", id: "t1" },
      { resource_type: "inquiry_candidate", id: "k1" }, { resource_type: "space_object", id: "th1" },
    ]);
    const focus = await entryDelivery(db, "owner", entry("inquiry.focus", { personal_focus: [], shared_focus_wip_limit: 3 }, { projectId: " p1 " }), open, sourced);
    expect(focus.delivered && focus.sources.get(TEAM), "the path's Project, trimmed as the read resolves it").toEqual([{ resource_type: "project", id: "p1" }]);
    const unnamed = await entryDelivery(db, "owner", entry("projects.overview", {
      project: { id: "p1" }, brief: null, in_progress: [], attention: [{ source_type: "task_merge", source_id: "m1", subject_refs: [{ id: "t1" }] }],
    }, { projectId: "p1" }), open, sourced);
    expect(unnamed).toEqual({ delivered: false, reason: "unverifiable_source" });
  });

  // A paged list's model page is read again on the database as the person (`releasablePage`), which no stub serves: these
  // reads' delivery runs on real PostgreSQL (`personReadsDb`'s shared-read matrix and model pages), and here each row's
  // attribution is checked on the row itself (`rowPointers`), as the delivery judges it.
  it("attributes a Task's linked rows to the Task and the linked object, and an evaluation to its recording Run", () => {
    const input = { params: { taskId: "t1" }, query: {} };
    expect(rowPointers(personReads()["tasks.artifacts"], { id: "l1", task_id: "t1", artifact_id: "a1", artifact: { id: "a1", title: "Itinerary" } }, input))
      .toEqual([{ resource_type: "task", id: "t1" }, { resource_type: "artifact", id: "a1" }]);
    // A linked Proposal's text is attributed from its stored record (`proposalModelProjection`); with none found
    // it names only the Proposal, beside the Task.
    expect(rowPointers(personReads()["tasks.proposals"], { id: "l2", task_id: "t1", proposal_id: "pr1", proposal: { id: "pr1", title: "Book" } }, input))
      .toEqual([{ resource_type: "task", id: "t1" }, { resource_type: "proposal", id: "pr1" }]);
    const evaluations = personReads()["tasks.evaluations"];
    // Per row; the ledger and read logs key them by type and id, so the Task is recorded once.
    expect([
      { id: "e1", task_id: "t1", run_id: "r1", summary: "Good", evidence_artifact_ids: ["a7", "a8"] },
      { id: "e2", task_id: "t1", run_id: null, summary: "Fine", evidence_artifact_ids: null },
    ].flatMap(row => rowPointers(evaluations, row, input) ?? [])).toEqual([
      // The Run it is of through that Run's own gate in full; each evidence Artifact by id alone, through its own gate.
      { resource_type: "task", id: "t1" }, { resource_type: "task_evaluation", id: "e1" }, { resource_type: "run", id: "r1", ownGate: true },
      { resource_type: "artifact", id: "a7", carriesContent: false, contentRead: false, ownGate: true },
      { resource_type: "artifact", id: "a8", carriesContent: false, contentRead: false, ownGate: true },
      { resource_type: "task", id: "t1" }, { resource_type: "task_evaluation", id: "e2" },
    ]);
  });

  it("releases a Task's Plan, Runs, progress and history with the Runs whose text they carry, and only names the rest", async () => {
    const planBody = {
      id: "pl1", source_task_id: "t1", root_run_id: "r0", name: "Kitchen", origin_planning_run_id: "r9",
      current_version: { planning_run_id: "r1", nodes: [{ id: "n1", title: "Measure", latest_run: { run_id: "r2", status: "succeeded" } }, { id: "n2", latest_run: null }] },
    };
    // The Plan's words are its planning Runs' output, read through each Run's own page (`runOutputModelInputs`, the
    // real-PostgreSQL Plan tests in personalRunModelClosureDb and personReadsDb). Where none of them can be shown, as
    // here, the model receives the Plan's own record alone, and the Task and the Runs it names are named only: the
    // source Task and root Run (their ids alone) by reference, never audited as read. The reduced copy carries no nodes,
    // so a node's latest Run (`r2`) is not named at all.
    const noRuns = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Queryable;
    const plan = await entryDelivery(noRuns, "owner", entry("tasks.plan", planBody, { taskId: "t1" }), open, sourced);
    expect(plan.delivered && plan.sources.get(TEAM)).toEqual([
      { resource_type: "plan", id: "pl1" }, { resource_type: "task", id: "t1", carriesContent: false, contentRead: false, gateLevel: "summary" },
      { resource_type: "run", id: "r0", carriesContent: false, contentRead: false },
    ]);
    expect(plan.delivered && plan.result).toMatchObject({ result: { id: "pl1", text_withheld: true } });
    expect(JSON.stringify(plan.delivered && plan.result)).not.toContain("Kitchen");
    expect(JSON.stringify(plan.delivered && plan.result)).not.toContain("Measure");
    expect(plan.delivered && (plan.result as { result: object }).result).not.toHaveProperty("origin_planning_run_id");
    // A Plan whose origin cannot be shown: the same reduction.
    expect(await entryDelivery(noRuns, "owner", entry("tasks.plan", { ...planBody, origin_planning_run_id: null }, { taskId: "t1" }), open, sourced))
      .toMatchObject({ delivered: true, result: { result: { id: "pl1", text_withheld: true } } });
    // A Task with no Plan answers null: nothing is released and nothing attributed.
    expect(await entryDelivery(db, "owner", entry("tasks.plan", null, { taskId: "t1" }), open, sourced))
      .toMatchObject({ delivered: true, count: 0, result: { result: null } });
    // A Run row: the model's copy is the explicit Run projection — its text, never its contract snapshot or
    // instruction. The contract names what the text was derived from, each input by the writer that froze it
    // (`runDirectInputs`); the model path resolves and gates them on the database (`personalRunModelDeepReadDb`).
    const deepContract = {
      source: { kind: "direct", id: null },
      workflow_input_json: {
        material_processing: { id: "op1", item_id: "si1", investigation: true },
        deep_read: { project_id: "p1", original: { snapshot_id: "ss1", artifact_id: "oa1", content_hash: "h1", plain_text: "Retained original text" }, following: { connection_id: "sc1" } },
        reading_following: { goal_id: "g1", version_id: "v1", connection_id: "sc2" },
      },
      upstream_inputs_json: { values: {}, bindings: [{ name: "a", source_run_id: "r7", artifact_id: "a7", value: "Upstream output" }] },
    };
    // The retained original is its snapshot of the item with the body Artifact and hash the read froze.
    expect(runDirectInputs({ contract_snapshot_json: deepContract })).toEqual({
      items: ["si1"], snapshots: [{ id: "ss1", item: "si1", artifact: "oa1", hash: "h1" }], connections: ["sc1", "sc2"],
      artifacts: ["oa1", "a7"], versions: [], runs: ["r7"], investigation: { job: "op1", item: "si1" }, supplied: null,
    });
    // A retained original named without the body it froze cannot be attributed.
    expect(runDirectInputs({ contract_snapshot_json: { ...deepContract, workflow_input_json: { ...deepContract.workflow_input_json,
      deep_read: { project_id: "p1", original: { snapshot_id: "ss1" } } } } })).toBeNull();
    // Project Research's formal writers: a synthesis is given its evidence matrix, a critique its report Archive
    // (written by its report Run), each at the version the writer froze; any other research input (a revision's
    // critique, a monitor comparison's material, a pass) or a contract without the frozen version is not identified.
    const research = (input: Record<string, unknown>) => runDirectInputs({ contract_snapshot_json: {
      source: { kind: "workflow", id: "w1" }, workflow_input_json: { project_research: input } }, id: "c1" });
    expect(research({ stage_key: "synthesis", evidence_matrix_artifact_id: "m1", evidence_matrix_sha256: "s1", evidence_matrix_source_connection_ids: ["sc1"] }))
      .toMatchObject({ artifacts: ["m1"], versions: [{ artifact: "m1", sha256: "s1", connections: ["sc1"] }], runs: [], supplied: null });
    expect(research({ stage_key: "synthesis_critique", report_run_id: "r9", archive_artifact_id: "ar1", archive_sha256: "s2" }))
      .toMatchObject({ artifacts: ["ar1"], versions: [{ artifact: "ar1", sha256: "s2", appendedBy: "c1" }], runs: ["r9"], supplied: null });
    for (const stage of [
      { stage_key: "synthesis_revision" }, { stage_key: "monitor_compare", source_item_ids: ["si1"] }, { operation_id: "op", run_kind: "pass" }, { stage_key: "synthesis" },
      { stage_key: "synthesis", evidence_matrix_artifact_id: "m1" }, { stage_key: "synthesis_critique", report_run_id: "r9" },
      { stage_key: "synthesis_critique", report_run_id: "r9", archive_artifact_id: "ar1" },
    ]) {
      expect(research(stage), JSON.stringify(stage)).toBeNull();
    }
    // A Plan's or workflow execution's input is supplied, pending its formal origin; no other source supplies one.
    expect(runDirectInputs({ contract_snapshot_json: { source: { kind: "workflow", id: "wv1" }, workflow_input_json: { goal: "Paint" },
      route_hints_json: { workflow_execution_id: "we1" } } })).toMatchObject({ supplied: { kind: "workflow", id: "wv1", execution: "we1", input: { goal: "Paint" } } });
    for (const contract of [
      { source: { kind: "automation", id: "au1" }, workflow_input_json: { goal: "Paint" } },
      { source: { kind: "workflow", id: "w1" }, workflow_input_json: { goal: "Paint", material_processing: { item_id: "si1" } } },
      { source: { kind: "direct" }, workflow_input_json: { source_annotation: { items: ["Annotated excerpt"] } } },
      { source: { kind: "plan" }, upstream_inputs_json: { bindings: [{ name: "a", source_run_id: null, artifact_id: null, value: "Annotated excerpt" }] } },
      { source: { kind: "direct" }, attachment_manifest_json: [{ artifact_id: "a1" }] },
    ]) expect(runDirectInputs({ contract_snapshot_json: contract }), JSON.stringify(contract)).toBeNull();
    // The row the model path annotated with its closure carries the Run through its own gate and every input,
    // an upstream Run as an input, never the row's own root.
    const closure = {
      pointers: [{ resource_type: "run", id: "r7", ownGate: true, input: true }, { resource_type: "artifact", id: "a7" }, { resource_type: "source_item", id: "si1" }],
      gates: [{ resource_type: "source_item", id: "si1", gate: "item", level: "full" }],
    };
    const annotated = { id: "r1", status: "succeeded", instruction: "Measure", output_json: { text: "Read it" }, contract_snapshot_json: deepContract, model_inputs: closure };
    expect(runModelPointers(annotated)).toEqual([{ resource_type: "run", id: "r1", ownGate: true }, ...closure.pointers]);
    expect(runModelGates(annotated)).toEqual(closure.gates);
    const projected = JSON.stringify(runModelRow(annotated));
    expect(projected).toContain("Read it");
    for (const hidden of ["contract_snapshot_json", "Retained original text", "Upstream output", "Measure", "model_inputs"]) expect(projected).not.toContain(hidden);
    expect(egressGroup(runModelPointers(annotated) as never, "run")).toEqual({
      root: [{ resource_type: "run", id: "r1" }],
      named: [{ resource_type: "run", id: "r7" }, { resource_type: "artifact", id: "a7" }, { resource_type: "source_item", id: "si1" }],
    });
    // A Task's Run rows (paged on the database for the model, `personReadsDb`): the link names the Task the read served
    // the row through, at summary level, and a Run whose closure is not annotated (none of it passed its gate) only
    // names the Run, its text withheld from the model's copy; a row without text needs no closure.
    const taskRuns = personReads()["tasks.runs"];
    const runRows = [
      { link: { id: "tr1", task_id: "t1", run_id: "r1", role: "primary" },
        run: { id: "r1", status: "succeeded", instruction: "Measure", output_json: { text: "Read it" }, contract_snapshot_json: deepContract } },
      { link: { id: "tr2", task_id: "t1", run_id: "r3", role: "primary" }, run: { id: "r3", status: "succeeded", output_json: null, error_message: null } },
    ];
    const taskInput = { params: { taskId: "t1" }, query: {} };
    expect(runRows.flatMap(row => rowPointers(taskRuns, row, taskInput) ?? [])).toEqual([
      { resource_type: "task", id: "t1", carriesContent: false, gateLevel: "summary" }, { resource_type: "run", id: "r1", carriesContent: false },
      { resource_type: "task", id: "t1", carriesContent: false, gateLevel: "summary" }, { resource_type: "run", id: "r3", carriesContent: false },
    ]);
    const modelRuns = runRows.map(row => taskRuns.modelRow!(row, taskInput));
    expect(modelRuns).toMatchObject([{ run: { id: "r1", output_json: null, body_withheld: true } }, { run: { id: "r3" } }]);
    for (const hidden of ["Read it", "Retained original text", "Upstream output", "Measure", "model_inputs"]) expect(JSON.stringify(modelRuns)).not.toContain(hidden);
    // A Task's work view gives the model only the links the person reads whole and the events whose references they
    // read alone (both judged on the database, `personReadsDb`): here, a database answering that the link and both
    // events are readable, and one answering that neither the link nor the event naming its Thread is.
    const workView = {
      task: { id: "t1", title: "Kitchen" }, evaluation: { id: "e1", summary: "Good" },
      events: [{ id: "ev1", data_json: { summary: "Mine" } }, { id: "ev2", data_json: { summary: "Agent's", run_id: "r1", reference_refs: [{ type: "inquiry_thread", id: "th1" }] } }],
      runs: [{ id: "r1", status: "succeeded" }], links: [{ entity_type: "inquiry_thread", entity_id: "th1", role: "investigates" }],
    };
    // The model's copy is the view read again as the person alone (`readTaskWorkView`): here the same view, its
    // evaluation of Run r1, no output.
    const at = "2026-01-01T00:00:00.000Z";
    const reread = (sql: string) => sql.includes("FROM tasks t") ? [{ id: "t1", project_id: "p1", title: "Kitchen", status: "ready", required_outputs_json: [] }]
      : sql.includes("FROM task_evaluations e") ? [{ id: "e1", run_id: "r1", recommendation: null, summary: "Good", created_at: at }]
      : sql.includes("ORDER BY e.occurred_at DESC") ? workView.events.map(event => ({ ...event, event_kind: "task.reported", occurred_at: at }))
      : sql.includes("FROM task_runs tr") ? [{ id: "r1", status: "succeeded", role: "primary", created_at: at }]
      : sql.includes("FROM task_entity_links l") && sql.includes("created_at ASC") ? workView.links
      : null;
    const judged = (links: object[], events: object[]) => ({
      // The event judgement also checks a link event's own link record, so it is told apart by its references first.
      query: async (sql: string) => ({ rows: reread(sql) ?? (sql.includes("history_ref") ? events : sql.includes("task_entity_links") ? links : []), rowCount: 0 }),
    }) as unknown as Queryable;
    const work = await entryDelivery(judged([{ task: "t1", thread: "th1" }], [{ id: "ev1" }, { id: "ev2" }]), "owner",
      entry("tasks.work", workView, { taskId: "t1" }), open, sourced);
    const unlinked = await entryDelivery(judged([], [{ id: "ev1" }]), "owner", entry("tasks.work", workView, { taskId: "t1" }), open, sourced);
    expect(unlinked.delivered && unlinked.result).toMatchObject({ result: { links: [], events: [{ id: "ev1" }] } });
    expect(JSON.stringify(unlinked.delivered && unlinked.result)).not.toContain("th1");
    // The Run its evaluation is of and each event's recording Run, through their own gate in full; each listed Run
    // through its own gate at summary level, nothing of it carried.
    expect(work.delivered && work.sources.get(TEAM)).toEqual([
      { resource_type: "task", id: "t1" }, { resource_type: "task_evaluation", id: "e1" }, { resource_type: "run", id: "r1", ownGate: true },
      { resource_type: "run", id: "r1", ownGate: true }, { resource_type: "space_object", id: "th1", carriesContent: false },
      { resource_type: "run", id: "r1", carriesContent: false, contentRead: false, ownGate: true }, { resource_type: "space_object", id: "th1", carriesContent: false },
    ]);
    // A history event (paged on the database for the model, `personReadsDb`): the Task its path names, the Run that
    // recorded it, and, named only, what it refers to — a checked reference and a settlement's evaluation.
    const history = personReads()["tasks.work_history"];
    const input = { params: { taskId: " t1 " }, query: {} };
    expect(rowPointers(history, { id: "ev1", seq: "2", data_json: {
      summary: "Linked", run_id: "r1", reference_refs: [{ type: "inquiry_thread", id: "th1" }], task_evaluation_id: "e1",
    } }, input)).toEqual([
      { resource_type: "task", id: "t1", gateLevel: "full" }, { resource_type: "run", id: "r1", ownGate: true },
      { resource_type: "space_object", id: "th1", carriesContent: false }, { resource_type: "task_evaluation", id: "e1", carriesContent: false },
    ]);
    expect(rowPointers(history, { id: "ev2", seq: "1", data_json: {} }, input)).toEqual([{ resource_type: "task", id: "t1", gateLevel: "full" }]);
    expect(rowPointers(history, { id: "ev3", seq: "1", data_json: { reference_refs: [{ id: "th1" }] } }, input)).toBeNull();
    expect(rowPointers(taskRuns, { link: { task_id: "t1" }, run: { status: "succeeded" } }, taskInput), "a Run row without its Run's id").toBeNull();
    // A re-read view whose link names no type, or whose event names an empty Run: nothing is released.
    for (const [label, malformed] of [
      ["a link without its type", (sql: string) => sql.includes("FROM task_entity_links l") && sql.includes("created_at ASC") ? [{ entity_id: "th1" }] : null],
      ["an event naming an empty Run", (sql: string) => sql.includes("ORDER BY e.occurred_at DESC") ? [{ id: "", event_kind: "task.reported", occurred_at: at, data_json: { run_id: "" } }]
        : sql.includes("FROM task_entity_links l") && sql.includes("created_at ASC") ? [] : null],
    ] as const) {
      const db = { query: async (sql: string) => ({ rows: malformed(sql) ?? reread(sql) ?? (sql.includes("history_ref") ? [{ id: "" }] : []), rowCount: 0 }) } as unknown as Queryable;
      expect(await entryDelivery(db, "owner", entry("tasks.work", workView, { taskId: "t1" }), open, sourced), label).toEqual({ delivered: false, reason: "unverifiable_source" });
    }
  });

  it("attributes a Task–Inquiry link row to its Thread and to the Task served in full, naming the link it is", () => {
    // These reads are paged for the model over releasable rows (`releasablePage`), which re-reads the database: their
    // delivery is covered against real PostgreSQL (personReadsDb); here, what each row is attributed to.
    const row = { id: "th1", statement: "Which week?", lifecycle_status: "active", roles: ["investigates"] };
    const threads = personReads()["tasks.inquiry_threads"];
    const input = { params: { taskId: "t1" }, query: {} };
    expect(rowPointers(threads, row, input)).toEqual([{ resource_type: "task", id: "t1", gateLevel: "full" }, { resource_type: "space_object", id: "th1" }]);
    expect(threads.taskInquiryLink?.(row, input)).toEqual({ task: "t1", thread: "th1" });
    expect(rowPointers(threads, { statement: "No id" }, input)).toBeNull();
    expect(threads.taskInquiryLink?.({ statement: "No id" }, input)).toBeNull();
    const tasks = personReads()["inquiry.threads.tasks"];
    const threadInput = { params: { projectId: "p1", threadId: "th1" }, query: {} };
    expect(rowPointers(tasks, { id: "t1", title: "Book", status: "ready", roles: [] }, threadInput))
      .toEqual([{ resource_type: "space_object", id: "th1" }, { resource_type: "task", id: "t1", gateLevel: "full" }]);
    expect(tasks.taskInquiryLink?.({ id: "t1" }, threadInput)).toEqual({ task: "t1", thread: "th1" });
    const result = personReads()["inquiry.threads.tasks.result"];
    expect(rowPointers(result, { task_id: "t1", status: "ready", artifacts: [] }, { params: { ...threadInput.params, taskId: "t1" }, query: {} }))
      .toEqual([{ resource_type: "space_object", id: "th1" }, { resource_type: "task", id: "t1", gateLevel: "full" }]);
    // A link group names its link; a stored group keeps it.
    expect(egressGroup([{ resource_type: "task", id: "t1" }, { resource_type: "space_object", id: "th1" }], "task", { task: "t1", thread: "th1" }))
      .toEqual({ root: [{ resource_type: "task", id: "t1" }], named: [{ resource_type: "space_object", id: "th1" }], association: { task: "t1", thread: "th1" } });
  });

  it("releases the objects a problem projection's steps and closeouts reference, under their canonical keys", async () => {
    const delivered = await entryDelivery(db, "owner", entry("inquiry.threads.problem", {
      thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null,
      steps: [{ id: "s1", thread_id: "th1", context_refs: [{ role: "input", ref: { type: "note", id: "n1" } }, { role: "output", ref: { type: "artifact", id: "a1" } }] }],
      closeouts: [{ id: "c1", thread_id: "th1", input_refs: [{ type: "task", id: "t1" }, { type: "inquiry_thread", id: "th2" }] }],
    }, { projectId: "p1", threadId: "th1" }, { limit: "1" }), open, sourced);
    expect(delivered.delivered && delivered.sources.get(TEAM)).toEqual([
      { resource_type: "space_object", id: "th1" }, { resource_type: "inquiry_step", id: "s1" }, { resource_type: "inquiry_round_closeout", id: "c1" },
      { resource_type: "space_object", id: "n1" }, { resource_type: "artifact", id: "a1" },
      { resource_type: "task", id: "t1" }, { resource_type: "space_object", id: "th2" },
      { resource_type: "space_object", id: "th1" },
    ]);
  });

  it("withholds a result whose rows lack the pointers their shape promises", async () => {
    for (const result of [
      entry("projects.board", { project: { id: "p1" }, cards: [{ title: "No id" }] }, { projectId: "p1" }),
      entry("projects.overview", { project: { id: "p1" }, in_progress: [] }, { projectId: "p1" }),
      entry("projects.summary", { tasks: 3 }, { projectId: "p1" }),
      entry("inquiry.threads.list", [{ id: "th1" }, { statement: "No id" }], { projectId: "p1" }),
      entry("inquiry.threads.steps", [{ id: "s1" }], { projectId: "p1", threadId: "th1" }),
      entry("tasks.artifacts", { items: [{ id: "l1", task_id: "t1", artifact: { title: "No link id" } }], total: 1 }, { taskId: "t1" }),
      entry("tasks.evaluations", { items: [{ id: "e1", task_id: "t1", run_id: "" }], total: 1 }, { taskId: "t1" }),
      entry("tasks.evaluations", { items: [{ id: "e1", task_id: "t1", run_id: null, evidence_artifact_ids: [""] }], total: 1 }, { taskId: "t1" }),
      entry("inquiry.threads.problem", { thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null, closeouts: [],
        steps: [{ id: "s1", thread_id: "th1", context_refs: [{ ref: { type: "web_page", id: "w1" } }] }] }, { projectId: "p1", threadId: "th1" }),
      entry("inquiry.threads.problem", { thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null, steps: [],
        closeouts: [{ id: "c1", thread_id: "th1", input_refs: [{ type: "task" }] }] }, { projectId: "p1", threadId: "th1" }),
      entry("inquiry.threads.problem", { thread_id: "th1", steps: [], closeouts: [] }, { projectId: "p1", threadId: "th1" }),
      entry("inquiry.threads.problem", { thread_id: "th1", steps: [], closeouts: [], round_start_ref: { kind: "round_closeout", id: "c1" }, current_focus: { stage: "frame" } }, { projectId: "p1", threadId: "th1" }),
    ]) {
      // A Task's evaluations are read again as the person alone (`modelBody`): its Task is readable, its evidence none.
      const reread = { query: async () => ({ rows: [], rowCount: 1 }) } as unknown as Queryable;
      expect(await entryDelivery(result.read === "tasks.evaluations" ? reread : db, "owner", result, open, sourced), result.read).toEqual({ delivered: false, reason: "unverifiable_source" });
    }
  });

  it("offers a smaller limit for a problem projection whose nested pages are too large, and that page fits", async () => {
    const step = (index: number) => ({ id: `s${index}`, thread_id: "th1", note: "x".repeat(3000) });
    const body = (count: number) => ({ thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null, steps: Array.from({ length: count }, (_, index) => step(index)), closeouts: [] });
    const params = { projectId: "p1", threadId: "th1" };
    const whole = await entryDelivery(db, "owner", entry("inquiry.threads.problem", body(20), params, { limit: "20" }), open, sourced);
    expect(whole).toMatchObject({ delivered: false, reason: "too_large", retryLimit: expect.any(Number) });
    const limit = (whole as { retryLimit: number }).retryLimit;
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(20);
    const page = await entryDelivery(db, "owner", entry("inquiry.threads.problem", body(limit), params, { limit: String(limit) }), open, sourced);
    expect(page).toMatchObject({ delivered: true });
    expect(JSON.stringify(page.delivered && page.result).length).toBeLessThanOrEqual(MAX_MODEL_RESULT_CHARS);
  });

  it("keeps the ordinary retry room: a page of one that fits within it is offered", async () => {
    // A message page of one whose JSON leaves the ordinary room (256) for the retried page's cursors and totals, though
    // not twice that: it is still offered.
    const message = (id: string, length: number) => ({ id, session_id: "s1", role: "user", content: "x".repeat(length) });
    const one = (length: number) => entry("sessions.messages", [message("m1", length)], { sessionId: "s1" }, { limit: "1" });
    const length = MAX_MODEL_RESULT_CHARS - 400 - JSON.stringify(one(0)).length;
    expect(JSON.stringify(one(length)).length).toBe(MAX_MODEL_RESULT_CHARS - 400);
    expect(await entryDelivery(db, "owner", entry("sessions.messages", [message("m1", length), message("m2", length)], { sessionId: "s1" }, { limit: "2" }), open, sourced))
      .toEqual({ delivered: false, reason: "too_large", retryLimit: 1 });
    expect(await entryDelivery(db, "owner", one(length), open, sourced)).toMatchObject({ delivered: true, count: 1 });
  });

  it("names the focus step and the round's start closeout of a problem projection even when they are off this page", async () => {
    const delivered = await entryDelivery(db, "owner", entry("inquiry.threads.problem", {
      thread_id: "th1", round_start_ref: { kind: "round_closeout", id: "c7" }, current_focus: { step_id: "s40", stage: "verify" },
      steps: [{ id: "s1", thread_id: "th1" }], closeouts: [],
    }, { projectId: "p1", threadId: "th1" }, { limit: "1" }), open, sourced);
    expect(delivered.delivered && delivered.sources.get(TEAM)).toEqual([
      { resource_type: "space_object", id: "th1" }, { resource_type: "inquiry_step", id: "s1" },
      { resource_type: "inquiry_round_closeout", id: "c7" }, { resource_type: "inquiry_step", id: "s40" },
    ]);
  });

  it("measures the offered page itself: an empty array costs nothing and arrays of different lengths are cut alike", async () => {
    const params = { projectId: "p1", threadId: "th1" };
    const big = (prefix: string, index: number) => ({ id: `${prefix}${index}`, thread_id: "th1", note: "x".repeat(13_200) });
    // Two steps of about 13k characters, no closeouts: one step per page fits.
    const two = { thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null, steps: [big("s", 1), big("s", 2)], closeouts: [] };
    const offered = await entryDelivery(db, "owner", entry("inquiry.threads.problem", two, params, { limit: "2" }), open, sourced);
    expect(offered).toEqual({ delivered: false, reason: "too_large", retryLimit: 1 });
    const one = await entryDelivery(db, "owner", entry("inquiry.threads.problem", { ...two, steps: two.steps.slice(0, 1) }, params, { limit: "1" }), open, sourced);
    expect(one).toMatchObject({ delivered: true, count: 1 });
    // Five small steps and two large closeouts: the size cuts both arrays.
    const mixed = {
      ...two, steps: Array.from({ length: 5 }, (_, index) => ({ id: `s${index}`, thread_id: "th1", note: "y".repeat(500) })),
      closeouts: [{ ...big("c", 1), note: "z".repeat(9_000) }, { ...big("c", 2), note: "z".repeat(9_000) }, { ...big("c", 3), note: "z".repeat(9_000) }],
    };
    const cut = await entryDelivery(db, "owner", entry("inquiry.threads.problem", mixed, params, { limit: "5" }), open, sourced);
    expect(cut).toMatchObject({ delivered: false, reason: "too_large", retryLimit: 2 });
    const page = await entryDelivery(db, "owner", entry("inquiry.threads.problem", { ...mixed, steps: mixed.steps.slice(0, 2), closeouts: mixed.closeouts.slice(0, 2) }, params, { limit: "2" }), open, sourced);
    expect(page).toMatchObject({ delivered: true });
    expect(JSON.stringify(page.delivered && page.result).length).toBeLessThanOrEqual(MAX_MODEL_RESULT_CHARS);
  });

  it("measures a problem projection's smaller page on its newest rows, the tail the read actually returns", async () => {
    const params = { projectId: "p1", threadId: "th1" };
    // Oldest first, as the projection returns them: three small steps, then four large ones (notes within 4,000).
    const step = (index: number, large: boolean) => ({ id: `s${index}`, thread_id: "th1", fact_order: index + 1,
      note: (large ? "n" : "m").repeat(large ? 3_999 : 100), statement: large ? "t".repeat(3_000) : "short" });
    const steps = Array.from({ length: 7 }, (_, index) => step(index, index >= 3));
    const body = (page: typeof steps) => ({ thread_id: "th1", round_start_ref: { kind: "thread", id: "th1" }, current_focus: null, steps: page, closeouts: [] });
    const offered = await entryDelivery(db, "owner", entry("inquiry.threads.problem", body(steps), params, { limit: "7" }), open, sourced);
    expect(offered).toMatchObject({ delivered: false, reason: "too_large" });
    const limit = (offered as { retryLimit: number }).retryLimit;
    // The first five rows would fit, but the read keeps the newest five, which do not.
    expect(JSON.stringify(body(steps.slice(0, 5))).length).toBeLessThan(MAX_MODEL_RESULT_CHARS);
    expect(JSON.stringify(body(steps.slice(-5))).length).toBeGreaterThan(MAX_MODEL_RESULT_CHARS);
    expect(limit).toBe(3);
    const page = await entryDelivery(db, "owner", entry("inquiry.threads.problem", body(steps.slice(-limit)), params, { limit: String(limit) }), open, sourced);
    expect(page).toMatchObject({ delivered: true, count: 1 });
    // Uneven closeouts are measured the same way: the newest (largest) decides.
    const closeout = (index: number) => ({ id: `c${index}`, thread_id: "th1", round_number: index + 1, summary: "c".repeat(index < 4 ? 50 : 3_999), input_refs: [] });
    const rounds = { ...body([]), closeouts: Array.from({ length: 10 }, (_, index) => closeout(index)) };
    const cut = await entryDelivery(db, "owner", entry("inquiry.threads.problem", rounds, params, { limit: "10" }), open, sourced);
    const roundLimit = (cut as { retryLimit?: number }).retryLimit;
    if (cut.delivered) throw new Error("ten closeouts were expected to exceed the cap");
    expect(roundLimit).toBeGreaterThan(0);
    const roundPage = await entryDelivery(db, "owner", entry("inquiry.threads.problem", { ...rounds, closeouts: rounds.closeouts.slice(-roundLimit!) }, params, { limit: String(roundLimit) }), open, sourced);
    expect(roundPage).toMatchObject({ delivered: true });
  });

});
