import { loadConfig, type ServerConfig } from "../../config.js";
import { HttpError, parsePage, type Queryable } from "../routeUtils/common.js";
import {
  modelBodyRows, namedOnly, optionalPointer, pointerAt, personReadEntry, referenceOnly, servedThrough, type DeliveredSourceGate, type ReadPointer,
} from "../systemActions/personReadEntry.js";
import { runOutputModelInputs } from "../runs/runModelClosure.js";
import type { RunModelInputs } from "../runs/runModelProjection.js";
import { PgPlanRepository } from "./repository.js";
import { nonEmptyString, optionalObject } from "../routeUtils/values.js";

const nested = (row: unknown, key: string) => optionalObject(row)?.[key];
const rows = (value: unknown) => Array.isArray(value) ? value : [null];
const deps = (db: Queryable, config?: ServerConfig) => new PgPlanRepository(db, config ?? loadConfig({}));

/**
 * Where the model channel keeps, on a Plan row, the closure of what its words were derived from
 * (`annotatePlanModelInputs`): `{ pointers, gates }`, or null when that cannot be shown. Only the model path writes
 * it; `planModelRow` never delivers it and the browser route never sees it.
 */
const PLAN_MODEL_INPUTS = "__plan_model_inputs";

/** A Plan as its readers receive it: the origin planning Run's id is kept for attribution only (`getPlan`). */
export const withoutPlanOrigin = (row: unknown) => {
  const plan = optionalObject(row);
  if (!plan || !("origin_planning_run_id" in plan)) return row;
  const { origin_planning_run_id: _origin, ...rest } = plan;
  return rest;
};

/** The current version's nodes are on the row (a Plan's detail, not a listed Plan's counts). */
const hasNodes = (row: unknown) => {
  const version = optionalObject(nested(row, "current_version"));
  return !!version && "nodes" in version;
};

/**
 * The Runs whose output a Plan row's words are: the Run that planned its first version (`origin_planning_run_id`:
 * its name and description, which a revision does not change) and, with its current version's nodes, budget and
 * definition, that version's planning Run. Null when the row carries words no such Run can be shown to have
 * written: its origin unknown (a Plan written before agent planning recorded it, or by another path).
 */
function planWriterRuns(row: Record<string, unknown>): string[] | null {
  const origin = nonEmptyString(row.origin_planning_run_id);
  if (!origin) return null;
  if (!hasNodes(row)) return [origin];
  // A current version whose planning Run is not recorded (a version written before it was, or by another path):
  // its nodes, budget and definition are nobody's attributable output, so the row keeps its own record alone —
  // never released under the first version's Run.
  const current = nonEmptyString(nested(row.current_version, "planning_run_id"));
  if (!current) return null;
  return current !== origin ? [origin, current] : [origin];
}

/**
 * The model path's step before Plan rows are judged (`PersonReadEntry.modelBody`): records on each row the closure
 * of its writing planning Runs (`PLAN_MODEL_INPUTS`), read as the person over the same connection — each Run as its
 * own page gives it in full, with every Run, Artifact, snapshot and Source item its own text was derived from
 * (`runOutputModelInputs`) — or null when any cannot be shown (another person's private or summary-only planning Run,
 * an upstream Source no longer the reader's). The browser route never runs this; its body is unchanged.
 */
export async function annotatePlanModelInputs(db: Queryable, identity: { spaceId: string; userId: string }, body: unknown): Promise<unknown> {
  // One after another: the read may run on one transaction's connection.
  // A Plan, the browser's bare array of them, or the model's page of it (`modelOffsetPage`).
  for (const value of modelBodyRows(body) ?? [body]) {
    const row = optionalObject(value);
    if (!row) continue;
    const writers = planWriterRuns(row);
    row[PLAN_MODEL_INPUTS] = writers ? await runOutputModelInputs(db, identity, writers) : null;
  }
  return body;
}

function modelInputs(row: unknown): RunModelInputs | null {
  const inputs = optionalObject(optionalObject(row)?.[PLAN_MODEL_INPUTS]);
  return inputs && Array.isArray(inputs.pointers) && Array.isArray(inputs.gates) ? inputs as unknown as RunModelInputs : null;
}

/**
 * What one Plan row carries. The Plan itself (judged through its source Task's read gate) and — on the model path,
 * when its words are attributed — its writing planning Runs and everything they were derived from, each an input
 * through its own read gate (`annotatePlanModelInputs`). The source Task and the root Run (their ids alone) are named
 * by reference, each node's latest Run (its status only) named; none is carried. A row the model path did not annotate (the browser route's) carries its
 * planning Runs as before.
 */
export function planPointers(row: unknown): Array<ReadPointer | null> {
  const value = optionalObject(row);
  const self = pointerAt("plan", value);
  if (!value || !self) return [null];
  const version = nested(row, "current_version");
  const named = [
    // Given by id alone: named in the ledger and the notice, never audited as read (`referenceOnly`). The Plan is read
    // only through it, at any level (`planSourceTaskReadSql`): the Task the row was served through (`servedThrough`).
    servedThrough("summary", referenceOnly(pointerAt("task", row, "source_task_id"))),
    ...optionalPointer("run", row, "root_run_id").map(referenceOnly),
  ];
  // Each node's latest Run is given with its status: named, and audited as the state of it the row gave — only where
  // the row's copy carries the nodes. A model copy reduced to its own record (`planWithoutText`) carries none.
  const nodeRuns = hasNodes(row)
    ? rows(nested(version, "nodes")).flatMap(node => optionalPointer("run", nested(node, "latest_run"), "run_id").map(namedOnly))
    : [];
  if (PLAN_MODEL_INPUTS in value) {
    const inputs = modelInputs(value);
    return inputs ? [self, ...named, ...nodeRuns, ...inputs.pointers] : [self, ...named];
  }
  return [
    self,
    ...("name" in value ? [pointerAt("run", row, "origin_planning_run_id")] : []),
    ...named,
    ...nodeRuns,
    ...(hasNodes(row) ? optionalPointer("run", version, "planning_run_id") : []),
  ];
}

/** How a Plan row delivers the Source items its words were derived from (its planning Runs' own reads, in full). */
export const planModelGates = (row: unknown): DeliveredSourceGate[] => modelInputs(row)?.gates ?? [];

/**
 * The node fields its planning Run wrote into a Plan's graph, given with the Plan's words. A node's execution record
 * — why it is blocked (a node Run's verification summary or failure text) and its metadata — is not its planner's
 * output: it is reduced to the node's status and its latest Run's status.
 */
const PLANNED_NODE_FIELDS = [
  "id", "plan_version_id", "node_key", "node_kind", "title", "description", "status", "assigned_agent_id", "runtime_profile_id",
  "capability_id", "prompt_asset_key", "risk_level", "acceptance_criteria_json", "definition_of_done", "required_outputs_json",
  "input_bindings_json", "max_runs", "max_cost", "max_duration_seconds", "verification_recipe_refs_json", "approval_proposal_id",
  "created_at", "updated_at", "latest_run",
] as const;
const plannedNode = (node: unknown) => {
  const value = optionalObject(node);
  if (!value) return node;
  const out: Record<string, unknown> = {};
  for (const field of PLANNED_NODE_FIELDS) if (field in value) out[field] = value[field];
  return out;
};

/** A Plan version's own state and counts: never its budget, definition or nodes, which its planning Run wrote. */
const VERSION_RECORD_FIELDS = new Set([
  "id", "version", "status", "planner_mode", "approval_proposal_id", "planning_run_id", "node_count", "depth", "pending_node_count",
  "created_at", "updated_at",
]);

/**
 * The budget cap a Plan version's planner declared (`createPlanFromAgent`: the Plan's own budget source, recorded
 * beside the inherited ones with the cap it declared), or null when it declared none. Never the version's stored
 * `cap`, which is the effective limit the server resolved from every source — the inherited ones (Space settings,
 * Task contracts, Workflow versions) the planner did not write and the reader need not read.
 */
const declaredCap = (budget: unknown, planId: unknown) => {
  const sources = optionalObject(budget)?.sources;
  const own = Array.isArray(sources)
    ? sources.find(source => nested(source, "source") && nonEmptyString(nested(nested(source, "source"), "kind")) === "plan"
      && nested(nested(source, "source"), "id") === planId)
    : undefined;
  const cap = nested(own, "max_cost");
  return typeof cap === "number" ? cap : null;
};

/**
 * The model's copy of a Plan version whose words were attributed: its own record (`VERSION_RECORD_FIELDS`) and what
 * its planning Run wrote — the nodes as planned (`plannedNode`), the budget cap it declared (`declaredCap`) and its
 * graph definition. Never what the server added beside them: the budget's inherited sources, their resolution,
 * ownership and effective limits (Space settings, Task contracts, Workflow versions the reader need not read), nor
 * the planner metadata stored with the definition, nor the version's tool call and Workflow references.
 */
const plannedVersion = (version: Record<string, unknown>, planId: unknown) => {
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(version).filter(([key]) => VERSION_RECORD_FIELDS.has(key)));
  if ("budget_json" in version) out.budget_json = { cap: declaredCap(version.budget_json, planId) };
  if ("definition_json" in version) {
    const definition = optionalObject(version.definition_json);
    out.definition_json = definition
      ? Object.fromEntries(Object.entries(definition).filter(([key]) => key === "graphVersion" || key === "definition"))
      : null;
  }
  if (Array.isArray(version.nodes)) out.nodes = version.nodes.map(plannedNode);
  return out;
};

/**
 * A Plan reduced to its own record: its status, source Task, root Run and its current version's state and counts —
 * never its name, description, nodes, budget or definition, nor the version's planning Run, whose words were withheld:
 * that Run is carried (and audited) only beside them (`planPointers`), so its id is not given without them.
 */
const planWithoutText = (row: unknown) => {
  const plan = optionalObject(withoutPlanOrigin(row));
  if (!plan) return row;
  const { name: _name, description: _description, [PLAN_MODEL_INPUTS]: _inputs, current_version: version, ...rest } = plan;
  const current = optionalObject(version);
  return {
    ...rest,
    current_version: current
      ? Object.fromEntries(Object.entries(current).filter(([key]) => VERSION_RECORD_FIELDS.has(key) && key !== "planning_run_id"))
      : version ?? null,
    text_withheld: true,
  };
};

/**
 * The model's copy of a Plan row: its words when they were attributed (`planPointers`), its current version as its
 * planner wrote it (`plannedVersion`); otherwise its own record alone (`planWithoutText`).
 */
export function planModelRow(row: unknown): unknown {
  const value = optionalObject(row);
  if (!value) return row;
  if (!modelInputs(value)) return planWithoutText(value);
  const { [PLAN_MODEL_INPUTS]: _inputs, ...plan } = optionalObject(withoutPlanOrigin(value))!;
  const version = optionalObject(plan.current_version);
  return version ? { ...plan, current_version: plannedVersion(version, plan.id) } : plan;
}

/** The row when the release refuses what its words were derived from: its own record alone. */
const planWithoutBody = (row: unknown) => {
  const value = optionalObject(row);
  return value ? { ...value, [PLAN_MODEL_INPUTS]: null } : row;
};

/** Everything a read of Plan DTOs (`plans.list`, `plans.get`, `tasks.plan`) needs for the model. */
export const planModel = {
  modelBody: annotatePlanModelInputs,
  pointers: (row: unknown) => planPointers(row),
  sourceGates: (row: unknown) => planModelGates(row),
  modelRow: (row: unknown) => planModelRow(row),
  modelWithoutBody: (row: unknown) => planWithoutBody(row),
  // A Plan given as its own record alone (`planWithoutText`): the receipt counts it, so the card says so.
  modelNarrowed: (row: unknown) => optionalObject(row)?.text_withheld === true,
  // The reduction names the Plan and what it only names: a Plan whose words cannot be attributed keeps its own record.
  reducesUnverifiable: true as const,
};

/** The Plan reads the browser and the personal Assistant share. */
export const planPersonReads = {
  list: personReadEntry({
    id: "plans.list", resource: "plan", limitQuery: true, url: "/api/v1/plans", deps,
    // A bare array paged by `limit`/`offset`, its Task gate applied before the page (`planSourceTaskReadSql`): the model's
    // page is chosen from the Plans it may receive as any offset page is (`modelOffsetPage`).
    modelOffsetPage: { page: q => parsePage(q, 50) },
    // Each row is a Plan with its current version's counts (no nodes): its name and description are its origin
    // planning Run's output, given only as that Run itself would be (`planModel`); otherwise the row is given as its
    // own record alone (`text_withheld`), and the page keeps its other Plans.
    ...planModel,
    read: (plans, identity, { query: q }) => {
      const { limit, offset } = parsePage(q, 50);
      return plans.listPlans(identity, limit, offset, { attribution: true });
    },
    browserBody: body => Array.isArray(body) ? body.map(withoutPlanOrigin) : body,
  }),
  get: personReadEntry({
    id: "plans.get", resource: "plan", url: "/api/v1/plans/:planId", deps,
    // As a source Task's Plan (`tasks.plan`): its words through its origin and current planning Runs (`planModel`).
    ...planModel,
    read: async (plans, identity, { params }) => {
      const plan = await plans.getPlan(identity, params.planId ?? "", undefined, { attribution: true });
      if (!plan) throw new HttpError(404, "Plan not found");
      return plan;
    },
    browserBody: withoutPlanOrigin,
  }),
};
