import { namedOnly, pointerAt, type DeliveredSourceGate, type ReadPointer } from "../systemActions/personReadEntry.js";
import { nonEmptyString, optionalObject } from "../routeUtils/values.js";

/**
 * The Web personal Assistant's model receives a Run row (`runs.list`, `tasks.runs`, `runs.get`) as this explicit
 * field set: what the Run is and what it produced — its status, timing and its own output and error text — never
 * what it was given. The browser DTO (`runToOut`) keeps its contract snapshot, whose workflow input (a deep read's
 * retained original, a material's item), upstream nodes' outputs and attachment locators are other objects'
 * content; none of it is in this projection.
 */
const RUN_MODEL_FIELDS = [
  "id", "space_id", "effective_access_level", "agent_id", "run_type", "run_role", "execution_kind", "runtime_key",
  "trigger_origin", "status", "mode", "project_id", "parent_run_id", "root_run_id", "workflow_version_id",
  "capability_id", "visibility", "access_level", "scheduled_at", "started_at", "ended_at", "created_at",
  "updated_at", "usage",
] as const;

/** The Run's own text: what it produced, withheld by `runToOut` from a summary-level reader. */
const RUN_BODY_FIELDS = ["output_json", "error_message", "error_json"] as const;

/**
 * Where the model channel keeps, on a browser Run row, the closure of what its text was derived from
 * (`runModelClosure.ts`, `annotateRunModelInputs`): `{ pointers, gates }`, or null when it cannot be shown.
 * Only the model path writes it; the projection below never delivers it.
 */
export const RUN_MODEL_INPUTS = "model_inputs";

/** The closure of one Run's text: every object it was derived from and the Source item gates it passed. */
export interface RunModelInputs {
  pointers: ReadPointer[];
  gates: DeliveredSourceGate[];
  /**
   * For each Source post-processing Run among the closure's roots, the prompt batch its writer froze in the Run's
   * contract (`source_post_processing_inputs_json`: the items and evidence its instruction was rendered from) — not
   * the whole closure, whose upstream Runs' inputs it was never given directly. What the model's copy of that Run's
   * outputs names as their batch (`attributedBatchMetadata`).
   */
  batches?: Record<string, { items: string[]; evidence: string[] }>;
}

/** A contract field that carries nothing: absent, null, or an empty list or object. */
const empty = (value: unknown) => value === undefined || value === null
  || (Array.isArray(value) && value.length === 0) || (!!optionalObject(value) && Object.keys(value as object).length === 0);

/** Whether the browser row carries any of the Run's own text. */
export function hasRunBody(run: Record<string, unknown>): boolean {
  return RUN_BODY_FIELDS.some(field => run[field] !== null && run[field] !== undefined);
}

/**
 * The inputs one Run's contract names, each by the formal writer that froze it, before any of them is judged:
 * `runModelClosure.ts` resolves the ones that need the database (an investigation's history, an upstream Run's
 * own contract, a supplied input's formal origin) and checks each object's read gate for the reader.
 */
export interface RunDirectInputs {
  /** Source items whose body the Run read, delivered through the item's own read gate in full. */
  items: string[];
  /**
   * Retained snapshots the Run was given, each with the Source item it must belong to and, when its writer froze
   * them, the body Artifact and content hash it must still carry (a deep read's frozen original).
   */
  snapshots: Array<{ id: string; item: string; artifact?: string; hash?: string }>;
  /** Source connections whose purpose the Run followed (`reading_following`, `deep_read.following`). */
  connections: string[];
  /** Artifacts whose content the Run was given (an evidence matrix, an upstream node's Artifact). */
  artifacts: string[];
  /**
   * The version of an Artifact rewritten in place that the Run was given, as its writer froze it: the digest of the
   * content read (`sha256` of its UTF-8 text) and, for an evidence matrix, the Source connections it named. The
   * Artifact must still be that version, or (`appendedBy`) that version with only the formal critique settlement's
   * limitations appended for this Run (`synthesisCoordinator.ts`).
   */
  versions: Array<{ artifact: string; sha256: string; connections?: string[]; appendedBy?: string }>;
  /** Upstream Runs whose output the Run was given; each is judged as a Run of its own, recursively. */
  runs: string[];
  /** A material investigation: the history its extraction job recorded (`materialProcessing/investigation.ts`). */
  investigation: { job: string; item: string } | null;
  /** Input supplied to run it, once shown to be its formal writer's (a Plan launch or a workflow execution). */
  supplied: { kind: "plan" | "workflow"; id: string; execution: string | null; input: unknown } | null;
}

/**
 * Workflow input keys of a material Run (`sources/materialProcessing/items.ts`): the material and deep read by
 * their Sources, the Source goal it follows (`reading_following`); `reading_method` only references the Project's
 * frozen reading method version (asset, version and hashes), which carries no Source content.
 */
const MATERIAL_INPUT_KEYS = new Set(["material_processing", "deep_read", "reading_following", "reading_method"]);
/**
 * Contract sources whose workflow input is what was supplied to run it: a Plan's launch input
 * (`plans/repository.ts`) or a workflow execution's input (`workflowExecutionService.ts`, its automation's
 * configured input). No automation writer freezes a workflow input of its own.
 */
const SUPPLIED_INPUT_SOURCES = new Set(["plan", "workflow"]);

/**
 * The inputs a Run's contract snapshot names, or null when it names one no formal writer accounts for:
 *
 * - a material's preparation or deep read (`material_processing`, `deep_read`, `reading_following`): the Source
 *   item read, its investigation's history, the retained original's snapshot and the Source the reading follows;
 * - a Project Research synthesis (`project_research.stage_key` `synthesis`, `synthesisCoordinator.ts`): the
 *   evidence matrix it was given, at the version its writer froze; its critique (`synthesis_critique`): the report
 *   Archive it rendered, at the version its writer froze, and the report Run that wrote it. A contract written
 *   before those versions were frozen cannot say which version was read, so its text is not released.
 *   Any other research input (a revision given a critique, a monitor comparison given new material, a research
 *   pass or synthesis-only execution) names inputs its contract does not identify, so it cannot be attributed;
 * - a Plan or workflow Run's own workflow input is what was supplied to run it, once its formal
 *   origin is shown (`runModelClosure.ts`); any other Run's workflow input (a domain's frozen inputs: annotation
 *   items, research notes, briefings, drafts) cannot be attributed here, so its text is not released;
 * - upstream inputs (`upstream_inputs_json.bindings`): each upstream Run's output and each Artifact handed over;
 *   a value with neither (an action's output) cannot be attributed;
 * - an attachment manifest cannot be attributed.
 *
 * The Task's contract text (done definition, acceptance criteria) is the Task's own.
 */
export function runDirectInputs(run: Record<string, unknown>): RunDirectInputs | null {
  const contract = optionalObject(run.contract_snapshot_json) ?? {};
  const out: RunDirectInputs = { items: [], snapshots: [], connections: [], artifacts: [], versions: [], runs: [], investigation: null, supplied: null };
  if (!empty(contract.workflow_input_json)) {
    const workflow = optionalObject(contract.workflow_input_json);
    if (!workflow) return null;
    const keys = Object.keys(workflow);
    if ("material_processing" in workflow && keys.every(key => MATERIAL_INPUT_KEYS.has(key))) {
      const material = optionalObject(workflow.material_processing);
      const item = nonEmptyString(material?.item_id);
      if (!material || !item) return null;
      out.items.push(item);
      if (material.investigation === true) {
        const job = nonEmptyString(material.id);
        if (!job) return null;
        out.investigation = { job, item };
      } else if (material.investigation !== undefined && material.investigation !== false) return null;
      if ("deep_read" in workflow) {
        const deep = optionalObject(workflow.deep_read);
        if (!deep) return null;
        if (!empty(deep.original)) {
          const original = optionalObject(deep.original);
          const snapshot = nonEmptyString(original?.snapshot_id), artifact = nonEmptyString(original?.artifact_id), hash = nonEmptyString(original?.content_hash);
          if (!snapshot || !artifact || !hash) return null;
          // The retained original: its snapshot of this item, carrying the body Artifact and hash the read froze.
          out.snapshots.push({ id: snapshot, item, artifact, hash });
          out.artifacts.push(artifact);
        }
        if (!empty(deep.following)) {
          const connection = nonEmptyString(optionalObject(deep.following)?.connection_id);
          if (!connection) return null;
          out.connections.push(connection);
        }
      }
      if (!empty(workflow.reading_following)) {
        const connection = nonEmptyString(optionalObject(workflow.reading_following)?.connection_id);
        if (!connection) return null;
        out.connections.push(connection);
      }
    } else if (keys.length === 1 && keys[0] === "project_research") {
      const research = optionalObject(workflow.project_research);
      const stage = nonEmptyString(research?.stage_key);
      if (stage === "synthesis") {
        // The matrix is rewritten in place by every later synthesis queue: the version this Run was given is the
        // one its writer froze (a contract without it cannot say which it read).
        const matrix = nonEmptyString(research?.evidence_matrix_artifact_id), sha256 = nonEmptyString(research?.evidence_matrix_sha256);
        const connections = research?.evidence_matrix_source_connection_ids;
        if (!matrix || !sha256 || !Array.isArray(connections) || !connections.every(id => typeof id === "string")) return null;
        out.artifacts.push(matrix);
        out.versions.push({ artifact: matrix, sha256, connections: connections as string[] });
      } else if (stage === "synthesis_critique") {
        // The critique renders the report Archive it read, at the version its writer froze, from the report Run.
        const report = nonEmptyString(research?.report_run_id), archive = nonEmptyString(research?.archive_artifact_id);
        const sha256 = nonEmptyString(research?.archive_sha256), self = nonEmptyString(run.id);
        if (!report || !archive || !sha256 || !self) return null;
        out.runs.push(report);
        out.artifacts.push(archive);
        out.versions.push({ artifact: archive, sha256, appendedBy: self });
      } else return null;
    } else {
      const source = optionalObject(contract.source);
      const kind = nonEmptyString(source?.kind), id = nonEmptyString(source?.id);
      // A domain key beside a supplied source is a domain's frozen input, never what a person supplied.
      if (!kind || !id || !SUPPLIED_INPUT_SOURCES.has(kind) || keys.some(key => MATERIAL_INPUT_KEYS.has(key) || key === "project_research")) return null;
      out.supplied = {
        kind: kind as "plan" | "workflow", id,
        execution: nonEmptyString(optionalObject(contract.route_hints_json)?.workflow_execution_id), input: workflow,
      };
    }
  }
  if (!empty(contract.upstream_inputs_json)) {
    const bindings = optionalObject(contract.upstream_inputs_json)?.bindings;
    if (!Array.isArray(bindings)) return null;
    for (const binding of bindings) {
      const value = optionalObject(binding);
      if (!value) return null;
      const upstream = nonEmptyString(value.source_run_id), artifact = nonEmptyString(value.artifact_id);
      if (upstream) out.runs.push(upstream);
      if (artifact) out.artifacts.push(artifact);
      if (!upstream && !artifact && value.value !== null && value.value !== undefined) return null;
    }
  }
  if (!empty(contract.attachment_manifest_json)) return null;
  return out;
}

/** The closure the model channel recorded on a browser Run row, or null when there is none or it is not one. */
function modelInputs(row: Record<string, unknown>): RunModelInputs | null {
  const inputs = optionalObject(row[RUN_MODEL_INPUTS]);
  return inputs && Array.isArray(inputs.pointers) && Array.isArray(inputs.gates) ? inputs as unknown as RunModelInputs : null;
}

/**
 * The pointers of a Run row the model receives: the Run, carrying its own text, and every input that text was
 * derived from, as the model channel resolved them (`annotateRunModelInputs`), each judged and attributed by the
 * release like any other content. A row without the Run's text — a summary-level reader's, or one whose inputs
 * cannot be shown, whose text `runModelRow` withholds — only names the Run. A Run carrying its text is delivered
 * through its own read gate (`ownGate`), so the release pins it to the reader's level and grant generation on it,
 * as it does each upstream Run whose output the text was derived from (`input`: carried, never the row's root).
 */
export function runModelPointers(run: unknown): Array<ReadPointer | null> {
  const row = optionalObject(run);
  const self = pointerAt("run", row);
  if (!row || !self) return [null];
  const inputs = hasRunBody(row) ? modelInputs(row) : null;
  return inputs ? [{ ...self, ownGate: true }, ...inputs.pointers] : [namedOnly(self)];
}

/** How the row delivers the Source items its text was derived from: each through its own read gate, in full. */
export function runModelGates(run: unknown): DeliveredSourceGate[] {
  const row = optionalObject(run);
  return row && hasRunBody(row) ? modelInputs(row)?.gates ?? [] : [];
}

/**
 * The browser Run row as the model receives it when the release refuses what its text was derived from for this
 * destination (`PersonReadEntry.modelWithoutBody`): no closure recorded, so it names only the Run
 * (`runModelPointers`) and `runModelRow` withholds the text while keeping the Run's own status and timing.
 */
export function runWithoutBody(run: unknown): unknown {
  const row = optionalObject(run);
  return row ? { ...row, [RUN_MODEL_INPUTS]: null } : run;
}

/**
 * The model's copy of a browser Run row: `RUN_MODEL_FIELDS` and the Run's own text, the latter only when its
 * inputs were shown (`runModelPointers`); otherwise `body_withheld` says the text stayed on the card.
 */
export function runModelRow(run: unknown): unknown {
  const row = optionalObject(run);
  if (!row) return run;
  const out: Record<string, unknown> = {};
  for (const field of RUN_MODEL_FIELDS) if (field in row) out[field] = row[field];
  if (!hasRunBody(row) || modelInputs(row)) for (const field of RUN_BODY_FIELDS) out[field] = row[field] ?? null;
  else Object.assign(out, Object.fromEntries(RUN_BODY_FIELDS.map(field => [field, null])), { body_withheld: true });
  return out;
}
