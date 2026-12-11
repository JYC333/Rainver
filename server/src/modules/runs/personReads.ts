import type { ServerConfig } from "../../config.js";
import { PgArtifactRepository } from "../artifacts/repository.js";
import { PgProposalRepository } from "../proposals/repository.js";
import { proposalModel } from "../proposals/proposalModelProjection.js";
import { HttpError, independentPoolOrNull, withRepeatableRead, type Queryable } from "../routeUtils/common.js";
import { bodyWithheld } from "../access/contentAccessTypes.js";
import { isolatedWorkspaceContract } from "../projectFolders/executionWorkspaces.js";
import { workspaceChangesForRun } from "../projectFolders/workspaceReadModel.js";
import { InvocationSnapshotService } from "../runtimeContext/index.js";
import { modelBodyRows, namedOnly, pathGated, personReadEntry, pointerAt, type PersonReadInput } from "../systemActions/personReadEntry.js";
import { PgRunToolIdentityRepository } from "./runToolIdentityRepository.js";
import { PgRunRepository, type VisibleRunRecord } from "./repository.js";
import { STABLE_RUN_FAILURE_REASON_CODES } from "./finalizationService.js";
import {
  runAttemptToOut, runEvaluationToOut, runFinalizationToOut, runStatusToOut, runSupervisorDecisionToOut, runToOut, verificationResultToOut,
} from "./runReadModel.js";
import { resolveRunRemoteness } from "./runRemoteness.js";
import { artifactModel } from "../artifacts/artifactModelProjection.js";
import { RUN_MODEL_INPUTS, runModelGates, runModelPointers, runModelRow, runWithoutBody } from "./runModelProjection.js";
import { annotateRunModelInputs } from "./runModelClosure.js";

export function boundedInt(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value == null || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/** The Runs list's page, as its route parses it: a `limit` within 1–200 (50 by default) and an `offset`. */
export const runListPage = (q: Readonly<Record<string, string | undefined>>) =>
  ({ limit: boundedInt(q.limit, 50, 1, 200), offset: boundedInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER) });

export const runArtifactsPersonRead = personReadEntry({
  id: "runs.artifacts", resource: "artifact", url: "/api/v1/runs/:runId/artifacts",
  limitQuery: true, sourceGatedPage: true,
  deps: (db: Queryable, config?: ServerConfig) => {
    if (!config) throw new Error("Run Artifact reads require the server configuration");
    return { db, config };
  },
  // The Run gate already checked the path id. Some Artifact summaries
  // deliberately suppress the producing Run id in the row's DTO.
  // A post-processing Artifact carries its writing Run read with its closure (`artifactModel`).
  ...artifactModel(row => row.id, (row, { params }) => [pointerAt("artifact", row), pointerAt("run", params, "runId")]),
  read: ({ db, config }, identity, { params, query }) => {
    const read = async (tx: Queryable) => {
      const run = await new PgRunRepository(tx).getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
      if (!run) throw new HttpError(404, "Run not found in this space");
      return new PgArtifactRepository(tx, config).listVisible(run.space_id, identity.userId, {
        runId: run.id,
        limit: boundedInt(query.limit, 100, 1, 200),
        offset: boundedInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      });
    };
    // Derived Artifact origin checks can lock rows and record reads.
    // Join the Assistant's audited transaction, or open a writable snapshot.
    return independentPoolOrNull(db)
      ? withRepeatableRead(db, read, { onExhausted: () => new HttpError(409, "The Run Artifact page changed; try again.") })
      : read(db);
  },
});

const withConfig = (db: Queryable, config?: ServerConfig) => {
  if (!config) throw new Error("Run reads require the server configuration");
  return { db, config };
};

/**
 * The Runs the person can see in one Space, newest first, as the Runs page lists them (`listRuns`: the Run's own
 * read gate and its Room). Each browser row is the Run DTO; the personal Assistant's model receives only
 * `runModelRow` of it — never the contract snapshot, instruction or prompt — with the Run's own text (output,
 * error) released only as the Run's other output is (`modelSourceLineage`) and as every input it was derived
 * from is (`runModelPointers`).
 */
/**
 * What the model receives of a page of Run DTOs (`runToOut` rows), for every read that lists Runs by the Run's own
 * read gate: each row's input closure recorded first (`annotateRunModelInputs`), then `runModelRow` of it with its
 * pointers and Source gates — never the contract snapshot, instruction or prompt.
 */
export const runPageModel = {
  modelBody: async (db: Queryable, identity: { spaceId: string; userId: string }, body: unknown) => {
    // The browser's bare array, or the model's offset page of it (`modelOffsetPage`).
    await annotateRunModelInputs(db, identity, modelBodyRows(body) ?? []);
    return body;
  },
  pointers: (row: unknown) => runModelPointers(row),
  sourceGates: (row: unknown) => runModelGates(row),
  modelRow: (row: unknown) => runModelRow(row),
};

/** The same for one Run DTO: a Run whose text this destination may not receive still gives its own state. */
export const runRowModel = {
  modelBody: async (db: Queryable, identity: { spaceId: string; userId: string }, body: unknown) => {
    await annotateRunModelInputs(db, identity, [body]);
    return body;
  },
  pointers: (row: unknown) => runModelPointers(row),
  sourceGates: (row: unknown) => runModelGates(row),
  modelWithoutBody: (row: unknown) => runWithoutBody(row),
  modelRow: (row: unknown) => runModelRow(row),
};

export const runListPersonRead = personReadEntry({
  id: "runs.list", resource: "run", url: "/api/v1/runs", limitQuery: true, modelOffsetPage: { page: runListPage },
  deps: withConfig,
  ...runPageModel,
  read: async ({ db, config }, identity, { query: q, scan }) => {
    const repository = new PgRunRepository(db, config);
    const runs = await repository.listRuns({
      space_id: identity.spaceId,
      user_id: identity.userId,
      status: q.status ?? null,
      mode: q.mode ?? null,
      agent_id: q.agent_id ?? null,
      project_folder_id: q.project_folder_id ?? null,
      project_id: q.project_id ?? null,
      workflow_version_id: q.workflow_version_id ?? null,
      capability_id: q.capability_id ?? null,
      run_role: q.run_role === "coordinator" ? "coordinator" : q.run_role === "execution" ? "execution" : null,
      ...runListPage(q), scan,
    });
    // One connection may be a transaction (the Assistant's read): its queries run one after another.
    const providers = new Map<string, Awaited<ReturnType<PgRunRepository["getModelProviderSummary"]>>>();
    const summaries: Array<Awaited<ReturnType<PgRunRepository["getModelProviderSummary"]>> | null> = [];
    for (const run of runs as VisibleRunRecord[]) {
      if (!run.model_provider_id) { summaries.push(null); continue; }
      const key = JSON.stringify([run.space_id, run.model_provider_id]);
      if (!providers.has(key)) providers.set(key, await repository.getModelProviderSummary(run.space_id, run.model_provider_id));
      summaries.push(providers.get(key) ?? null);
    }
    const remote = await resolveRunRemoteness(repository.queryable, runs);
    return runs.map((run, index) => runToOut(run, summaries[index] ?? null, { executes_remotely: remote.has(run.id) }));
  },
});

/**
 * One Run the person can see (`getVisibleRun`: its Room, its own read gate and its domain's), as the Run page
 * reads it: the Run DTO with its invocation snapshots, the readable Tasks it is linked to, its workspace changes
 * and its work Skill hash. The personal Assistant's model receives `runModelRow` of the Run — its own text only
 * as `runs.list` releases it — with the Skill hash. The linked Tasks (their titles, each filtered by the Task's
 * read gate when the page is read), the invocation snapshots and workspace changes stay on the person's card: a
 * title is the Task's content, judged by a gate the model channel does not pin, so the model, its ledger and its
 * notices neither carry nor name them (`tasks.get` and `tasks.list` deliver a Task under its own entry).
 */
export const runDetailPersonRead = personReadEntry({
  id: "runs.get", resource: "run", url: "/api/v1/runs/:runId",
  deps: withConfig,
  modelBody: async (db, identity, body) => {
    await annotateRunModelInputs(db, identity, [body]);
    return body;
  },
  pointers: row => runModelPointers(row),
  sourceGates: row => runModelGates(row),
  // A Run whose text this destination may not receive still gives its own state, naming the Run alone (a page of
  // Runs counts such a row as withheld instead).
  modelWithoutBody: row => runWithoutBody(row),
  modelRow: row => ({
    ...(runModelRow(row) as Record<string, unknown>),
    work_skill: (row as Record<string, unknown>).work_skill ?? null,
  }),
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    // One connection may be a transaction (the Assistant's read): its queries run one after another.
    const provider = await repository.getModelProviderSummary(run.space_id, run.model_provider_id);
    // A remote run records a provider it never used, so the read model has to know where it actually executes.
    const remote = await resolveRunRemoteness(repository.queryable, [run]);
    const invocationSnapshots = await new InvocationSnapshotService(db).listSafeForInvocation(run.space_id, run.id);
    const linked = await repository.linkedTasksForViewer(run.space_id, run.id, identity.userId);
    const workSkillContentHash = await new PgRunToolIdentityRepository(repository.queryable).workSkillContentHash(run.space_id, run.id);
    const workspaceChanges = !isolatedWorkspaceContract(run.contract_snapshot_json) || bodyWithheld(run.effective_access_level)
      ? [] : await workspaceChangesForRun(db, run, identity.userId);
    return {
      ...runToOut(run, provider, { executes_remotely: remote.has(run.id) }),
      invocation_snapshots: invocationSnapshots,
      linked_tasks: linked,
      workspace_changes: workspaceChanges,
      // A hash of code-owned Skill text, not Run content, so a summary viewer sees it too.
      work_skill: workSkillContentHash ? { content_hash: workSkillContentHash } : null,
    };
  },
});

/**
 * One Run's current status (`runStatusToOut`), as its page polls it: the Run's own read gate (`getVisibleRun`), its
 * status, type, mode, runtime, timing, model selection and error text (withheld from a summary-level reader). The
 * personal Assistant's model receives `runModelRow` of it with the model selection: its error text is the Run's own
 * text, kept only as `runs.list` keeps it — every input the Run was derived from shown, gated and released
 * (`annotateRunModelInputs`, from the Run's contract, which the status body does not carry) — and otherwise
 * withheld while the row names the Run.
 */
export const runStatusPersonRead = personReadEntry({
  id: "runs.status", resource: "run", url: "/api/v1/runs/:runId/status",
  deps: withConfig,
  modelBody: async (db, identity, body) => {
    const row = body && typeof body === "object" ? body as Record<string, unknown> : null;
    if (!row || typeof row.id !== "string") return body;
    const { rows: [contract] } = await db.query<{ contract_snapshot_json: unknown; root_run_id: string | null; parent_run_id: string | null }>(
      "SELECT contract_snapshot_json, root_run_id, parent_run_id FROM runs WHERE space_id=$1 AND id=$2", [identity.spaceId, row.id]);
    if (!contract) return body;
    // The closure is judged on the Run's contract; only its result is kept on the status row.
    const full: Record<string, unknown> = { ...row, ...contract };
    await annotateRunModelInputs(db, identity, [full]);
    if (RUN_MODEL_INPUTS in full) row[RUN_MODEL_INPUTS] = full[RUN_MODEL_INPUTS];
    return body;
  },
  pointers: row => runModelPointers(row),
  sourceGates: row => runModelGates(row),
  // A Run whose text this destination may not receive still gives its own state, naming the Run alone (a page of
  // Runs counts such a row as withheld instead).
  modelWithoutBody: row => runWithoutBody(row),
  modelRow: row => ({
    ...(runModelRow(row) as Record<string, unknown>),
    model_selection: (row as Record<string, unknown>).model_selection ?? null,
  }),
  read: async ({ db, config }, identity, { params }) => {
    const run = await new PgRunRepository(db, config).getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    return runStatusToOut(run);
  },
});

/** What the model receives of one attempt: its number, status, timing and exit code — never its error. */
const ATTEMPT_MODEL_FIELDS = [
  "id", "run_id", "attempt_number", "status", "started_at", "ended_at", "last_activity_at",
  "cancel_requested_at", "cancel_confirmed_at", "exit_code", "created_at", "updated_at",
] as const;
/** What the model receives of one retry decision: the decision and its budget — never its reason or metadata. */
const DECISION_MODEL_FIELDS = [
  "id", "run_id", "attempt_id", "decision", "next_attempt_number", "total_estimated_cost_usd", "max_cost_usd", "created_at",
] as const;
const pickFields = (row: unknown, fields: readonly string[]) => {
  const value = row && typeof row === "object" ? row as Record<string, unknown> : {};
  return Object.fromEntries(fields.filter(field => field in value).map(field => [field, value[field]]));
};

/**
 * One Run's attempts and its supervisor's retry decisions, as its page reads them (`getVisibleRun`: its Room, its
 * own read gate and its domain's; an attempt's error and a decision's metadata withheld from a summary-level
 * reader). The personal Assistant's model receives only each attempt's own record (number, status, timing, exit
 * code) and each decision with its budget: an attempt's error code and body and a decision's reason and metadata
 * can carry the Run's own error text, so they stay on the person's card, and the row only names the Run
 * (`namedOnly`): it carries none of the Run's text.
 */
export const runAttemptsPersonRead = personReadEntry({
  id: "runs.attempts", resource: "run", url: "/api/v1/runs/:runId/attempts",
  deps: withConfig,
  pointers: (_row, { params }) => [namedOnly(pointerAt("run", params, "runId"))],
  modelRow: row => {
    const body = row && typeof row === "object" ? row as { attempts?: unknown[]; supervisor_decisions?: unknown[] } : {};
    return {
      attempts: (body.attempts ?? []).map(attempt => pickFields(attempt, ATTEMPT_MODEL_FIELDS)),
      supervisor_decisions: (body.supervisor_decisions ?? []).map(decision => pickFields(decision, DECISION_MODEL_FIELDS)),
    };
  },
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    // One connection may be a transaction (the Assistant's read): its queries run one after another.
    const attempts = await repository.listRunAttempts(run.space_id, run.id);
    const decisions = await repository.listRunSupervisorDecisions(run.space_id, run.id);
    const level = run.effective_access_level;
    return {
      attempts: attempts.map(attempt => runAttemptToOut(attempt, level)),
      supervisor_decisions: decisions.map(decision => runSupervisorDecisionToOut(decision, level)),
    };
  },
});

/** What the model receives of one verification result: the verifier, its status and timing — never its findings. */
const VERIFICATION_MODEL_FIELDS = [
  "id", "run_id", "attempt_number", "verifier_type", "verifier_version", "status", "started_at", "completed_at", "created_at",
] as const;

/**
 * One Run's verification results, as its page reads them (`getVisibleRun`: its Room, its own read gate and its
 * domain's; a result's summary, evidence and details withheld from a summary-level reader), at both of the
 * page's routes. The personal Assistant's model receives only each result's own record (verifier, status,
 * attempt and timing): a summary, evidence references and details are the verifier's findings about the Run's
 * output and can quote it, so they stay on the person's card, and the row only names the Run (`namedOnly`).
 */
export const runVerificationsPersonRead = personReadEntry({
  id: "runs.verifications", resource: "run", url: "/api/v1/runs/:runId/verifications",
  aliases: ["/api/v1/runs/:runId/verification"],
  deps: withConfig,
  pointers: (_row, { params }) => [namedOnly(pointerAt("run", params, "runId"))],
  // The page is a list: each result is its own row.
  modelRow: row => pickFields(row, VERIFICATION_MODEL_FIELDS),
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    const results = await repository.listVerificationResults(run.space_id, run.id);
    return results.map(result => verificationResultToOut(result, run.effective_access_level));
  },
});

/**
 * A failure reason code as the model receives it: a stable code this service writes passes; any other
 * value — a diagnostic an adapter or runtime reported as its error code — becomes the generic `unknown`.
 * The person's page keeps the stored value.
 */
const withStableFailureReason = (row: Record<string, unknown>) => (
  typeof row.failure_reason_code === "string" && !STABLE_RUN_FAILURE_REASON_CODES.has(row.failure_reason_code)
    ? { ...row, failure_reason_code: "unknown" }
    : row
);

/** What the model receives of one evaluation: the evaluator, its outcome and failure codes — never its evidence. */
const EVALUATION_MODEL_FIELDS = [
  "id", "run_id", "evaluator_type", "evaluator_version", "outcome_status", "failure_layer", "failure_reason_code",
  "trajectory_status", "evaluated_at",
] as const;

/**
 * One Run's evaluations, as its page lists them (`getVisibleRun`; evidence, rule trace and notes withheld from a
 * summary-level reader). The personal Assistant's model receives each evaluation's own record — the evaluator,
 * its outcome, stable failure codes (any other reported code as `unknown`) and time: its evidence, rule trace and notes judge the Run's output and can
 * quote it, so they stay on the person's card, and the row only names the Run (`namedOnly`).
 */
export const runEvaluationsPersonRead = personReadEntry({
  id: "runs.evaluations", resource: "run", url: "/api/v1/runs/:runId/evaluations",
  deps: withConfig,
  pointers: (_row, { params }) => [namedOnly(pointerAt("run", params, "runId"))],
  modelRow: row => withStableFailureReason(pickFields(row, EVALUATION_MODEL_FIELDS)),
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    const evaluations = await repository.listRunEvaluations(run.space_id, run.id);
    return evaluations.map(evaluation => runEvaluationToOut(evaluation, run.effective_access_level));
  },
});

/** What the model receives of one finalization: its state, outcome codes and settlement — never its error or metadata. */
const FINALIZATION_MODEL_FIELDS = [
  "id", "run_id", "attempt_number", "finalizer_version", "status", "run_evaluation_id", "task_evaluation_id",
  "outcome_status", "failure_layer", "failure_reason_code", "trajectory_status", "finalized_at", "created_at", "settlement",
] as const;

/**
 * One Run's finalizations, as its page lists them (`getVisibleRun`; skipped reasons, error and metadata withheld
 * from a summary-level reader). The personal Assistant's model receives each finalization's own record — its
 * status, outcome and stable failure codes (any other reported code as `unknown`), the evaluations it wrote and its settlement (a stable reason code, never the
 * error text): skipped reasons, the error and metadata can carry the Run's error text and output, so they stay on
 * the person's card, and the row only names the Run (`namedOnly`).
 */
export const runFinalizationsPersonRead = personReadEntry({
  id: "runs.finalizations", resource: "run", url: "/api/v1/runs/:runId/finalizations",
  deps: withConfig,
  pointers: (_row, { params }) => [namedOnly(pointerAt("run", params, "runId"))],
  modelRow: row => withStableFailureReason(pickFields(row, FINALIZATION_MODEL_FIELDS)),
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    const finalizations = await repository.listRunFinalizations(run.space_id, run.id);
    return finalizations.map(finalization => runFinalizationToOut(finalization, run.effective_access_level));
  },
});

/**
 * A singular Run record's pointers, by what the row actually gives: the record itself (`resource`, an evaluation or a
 * finalization: the fields the model copy keeps are its own), which is the row's root and what is counted as read;
 * and the Run its path names, through whose gate (`getVisibleRun`), Room and notice the record is read (`pathGated`):
 * in the ledger and named beside the record in the members' notice, pinned through the Run's own gate at summary level
 * (a revocation, re-grant or deletion of the Run stops a continued context), never carrying its output's lineage and
 * never counted as read.
 */
const latestRecordPointers = (resource: string) => (row: unknown, { params }: PersonReadInput) =>
  [pointerAt(resource, row), pathGated(pointerAt("run", params, "runId"))];

/**
 * One Run's latest evaluation, the singular spelling the Run page reads first: the same Run gate (`getVisibleRun`),
 * the same row as `runs.evaluations` gives it to the browser and the model copy — one object, or a 404 while the Run
 * has none — attributed to the evaluation it is (`latestRecordPointers`).
 */
export const runEvaluationPersonRead = personReadEntry({
  id: "runs.evaluation", resource: "run_evaluation", url: "/api/v1/runs/:runId/evaluation",
  deps: withConfig,
  pointers: latestRecordPointers("run_evaluation"), modelRow: runEvaluationsPersonRead.modelRow,
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    const evaluation = await repository.getLatestRunEvaluation(run.space_id, run.id);
    if (!evaluation) throw new HttpError(404, `No evaluation found for run '${run.id}'. POST /runs/${run.id}/finalize first.`);
    return runEvaluationToOut(evaluation, run.effective_access_level);
  },
});

/** One Run's latest finalization, as `runs.evaluation` is to `runs.evaluations`, attributed to the finalization it is. */
export const runFinalizationPersonRead = personReadEntry({
  id: "runs.finalization", resource: "run_finalization", url: "/api/v1/runs/:runId/finalization",
  deps: withConfig,
  pointers: latestRecordPointers("run_finalization"), modelRow: runFinalizationsPersonRead.modelRow,
  read: async ({ db, config }, identity, { params }) => {
    const repository = new PgRunRepository(db, config);
    const run = await repository.getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    const finalization = await repository.getLatestRunFinalization(run.space_id, run.id);
    if (!finalization) throw new HttpError(404, `No finalization found for run '${run.id}'. POST /runs/${run.id}/finalize first.`);
    return runFinalizationToOut(finalization, run.effective_access_level);
  },
});

/**
 * The proposals one Run the person can see created, as the Run page lists them: the Run's own read gate
 * (`getVisibleRun`), then the proposals the person can see (`listVisible`, `createdByRunId`); every status unless
 * one is asked for, newest first. Each row is the proposal as `proposals.list` delivers it to the model
 * (`proposalModel`): its text only as far as the Run that wrote it — with every input that Run's own text was
 * derived from — and its report, citations and provenance are released, otherwise its reviewed metadata. The path's
 * Run is also named (`namedOnly`).
 */
export const runProposalsPersonRead = personReadEntry({
  id: "runs.proposals", resource: "proposal", url: "/api/v1/runs/:runId/proposals", limitQuery: true,
  deps: withConfig,
  ...proposalModel,
  pointers: (row, { params }) => [...proposalModel.pointers(row), namedOnly(pointerAt("run", params, "runId"))],
  read: async ({ db, config }, identity, { params, query: q }) => {
    const run = await new PgRunRepository(db, config).getVisibleRun(identity.spaceId, identity.userId, params.runId ?? "");
    if (!run) throw new HttpError(404, "Run not found in this space");
    return new PgProposalRepository(db).listVisible(run.space_id, identity.userId, {
      status: q.status === "all" ? null : q.status ?? null,
      createdByRunId: run.id,
      limit: boundedInt(q.limit, 100, 1, 200),
      offset: boundedInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER),
    });
  },
});
