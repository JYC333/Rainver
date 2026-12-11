import type { Queryable } from "../routeUtils/common.js";
import { resolveContentResourceType } from "../ontology/entities.js";
import { evidenceModelInputs } from "../runs/runModelClosure.js";
import type { RunModelInputs } from "../runs/runModelProjection.js";
import { namedOnly, optionalPointer, pointerAt, referenceOnly, type DeliveredSourceGate, type ReadPointer } from "../systemActions/personReadEntry.js";
import { attributedBatchMetadata } from "./postProcessingModelMetadata.js";

/**
 * Where the model channel keeps, on a browser evidence row (`evidenceOut`), what its text carries besides the evidence
 * itself (`evidenceModelInputs`): `{ pointers, gates }`, or null when its text cannot be given. Only the model path
 * writes it (`annotateEvidenceModelInputs`); the model's copy never delivers it, and the browser body never has it.
 */
export const EVIDENCE_MODEL_INPUTS = "model_inputs";

/**
 * The evidence row's own text: what it was extracted as and what it names of its source (its title and excerpt, the
 * source's address, title and author, its metadata, the Artifact holding it). The browser serves the excerpt, hash,
 * Artifact, address and metadata only at `full` level and keeps the titles and author at `summary`; the model receives
 * none of them unless the row's text is given through the evidence's formal gate (`evidenceModelPointers`).
 */
const EVIDENCE_TEXT_FIELDS = [
  "title", "content_excerpt", "content_hash", "artifact_id", "source_uri", "source_title", "source_author", "metadata_json",
] as const;

/**
 * The evidence row's own record, as the model receives it when its text is not given: ids, timestamps, the reader's
 * level and the closed vocabularies the schema checks (`evidence_type`, `trust_level`, `status`) or the server writes
 * (`STABLE_VALUES`). Any other field — one the browser DTO adds later included — stays on the card with the text, and
 * so does the Run that wrote it (`created_by_run_id`): its output is that text, given only beside it.
 */
const EVIDENCE_RECORD_FIELDS = [
  "id", "space_id", "project_id", "source_item_id", "extraction_job_id", "source_snapshot_id", "source_object_type", "source_object_id",
  "evidence_type", "occurred_at", "trust_level", "extraction_method", "confidence", "status", "effective_access_level",
  "created_by_user_id", "created_by_agent_id", "created_at", "updated_at",
] as const;

/**
 * Fields of the row's own record any writer may set to free text (the formal `source.evidence.create` takes any
 * `extraction_method` and `source_object_type` up to 64 characters): only a value the server itself writes is kept;
 * any other is withheld with the text (null). `source_object_type` is also kept when it names a registered ontology
 * type with a content gate.
 */
const STABLE_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  evidence_type: new Set(["document", "excerpt", "event", "log", "artifact", "claim", "summary"]),
  trust_level: new Set(["trusted", "normal", "untrusted"]),
  status: new Set(["candidate", "active", "rejected", "archived"]),
  effective_access_level: new Set(["full", "summary"]),
  extraction_method: new Set([
    "manual", "manual_action", "full_text", "pdf_text_v1", "structured_html_v1", "markdown_v1", "plain_text_v1", "agent_provided_v1",
    "internal_normalization", "source_post_processing", "connection_scan", "custom_source_handler", "source_recipe",
  ]),
  source_object_type: new Set(["source_item", "artifact", "activity_record", "run_event", "manual", "reader_annotation"]),
};

function stableValue(field: string, value: unknown): unknown {
  const allowed = STABLE_VALUES[field];
  if (field === "confidence") return typeof value === "number" && Number.isFinite(value) ? value : null;
  if (!allowed || value === null || value === undefined) return value ?? null;
  if (typeof value !== "string") return null;
  if (allowed.has(value)) return value;
  return field === "source_object_type" && resolveContentResourceType(value) ? value : null;
}

const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function modelInputs(row: Record<string, unknown>): RunModelInputs | null {
  const inputs = record(row[EVIDENCE_MODEL_INPUTS]);
  return inputs && Array.isArray(inputs.pointers) && Array.isArray(inputs.gates) ? inputs as unknown as RunModelInputs : null;
}

/** The objects an evidence row names by id: its Source item, snapshot, Artifact, Project, writing Run and origin. */
function namedPointers(row: Record<string, unknown>): Array<ReadPointer | null> {
  return idPointers(row).map(namedOnly);
}

/** The resource an evidence row's origin names (`source_object_type`), or null when it names none the server reads. */
function originType(type: unknown): string | null {
  return typeof type === "string"
    ? (type === "activity_record" ? "activity" : type === "run_event" ? type : resolveContentResourceType(type) ?? null)
    : null;
}

function idPointers(row: Record<string, unknown>): Array<ReadPointer | null> {
  const origin = originType(row.source_object_type);
  return [
    ...optionalPointer("source_item", row, "source_item_id"),
    ...optionalPointer("source_snapshot", row, "source_snapshot_id"),
    ...optionalPointer("artifact", row, "artifact_id"),
    ...optionalPointer("project", row, "project_id"),
    ...optionalPointer("run", row, "created_by_run_id"),
    ...(origin ? optionalPointer(origin, row, "source_object_id") : []),
  ];
}

/**
 * The model path's step before an evidence page or detail is judged: each row served in full is given its text's
 * closure (`evidenceModelInputs`: the evidence through its formal gate in full, every Run whose output it carries with
 * that Run's own closure) — the judgement a Proposal borrowing the same evidence passes. A row served at summary level
 * carries no text for the model, so it is given none. Rows are read one after another: the read may run on one
 * transaction's connection.
 */
export async function annotateEvidenceModelInputs(db: Queryable, identity: { spaceId: string; userId: string }, body: unknown): Promise<unknown> {
  const page = record(body);
  const rows = page && Array.isArray(page.items) ? page.items : [body];
  for (const value of rows) {
    const row = record(value);
    if (!row || typeof row.id !== "string") continue;
    row[EVIDENCE_MODEL_INPUTS] = row.effective_access_level === "full" ? await evidenceModelInputs(db, identity, row.id) : null;
  }
  return body;
}

/**
 * What one evidence row carries. On the model path: its text given through the evidence's own formal gate (`ownGate`:
 * pinned to the reader's level and generation on it — its sources, their connections and the subscription, window or
 * grant that admitted the reader — and judged again by that gate whenever the context continues), with every Run whose
 * output it carries (the Run that wrote it among them) as an input; or, when its text is not given (a summary-level
 * row, a closure that cannot be shown), the row's own record, still judged by its Source lineage but never audited as
 * read. What the model's copy names by id (`evidenceModelRow`: never an id it withheld) is named by reference alone,
 * so the ledger, the notice and the content-read audits see exactly the copy the model received. A row the model path
 * did not annotate (the browser card's) carries the evidence as before.
 */
export function evidenceModelPointers(row: unknown): Array<ReadPointer | null> {
  const value = record(row);
  const self = pointerAt("extracted_evidence", value);
  if (!value || !self) return [null];
  if (!(EVIDENCE_MODEL_INPUTS in value)) return [self, ...namedPointers(value)];
  const named = idPointers(record(evidenceModelRow(value))!).map(referenceOnly);
  const inputs = modelInputs(value);
  return inputs ? [{ ...self, ownGate: true }, ...inputs.pointers, ...named] : [{ ...self, contentRead: false }, ...named];
}

/** How the row delivers the Source items its producing Runs read (each through its own read gate, in full). */
export function evidenceModelGates(row: unknown): DeliveredSourceGate[] {
  const value = record(row);
  return value ? modelInputs(value)?.gates ?? [] : [];
}

/** The row when the release refuses what its text carries for this destination: its own record alone. */
export function evidenceWithoutText(row: unknown): unknown {
  const value = record(row);
  return value ? { ...value, [EVIDENCE_MODEL_INPUTS]: null } : row;
}

/**
 * The model's copy of a browser evidence row: the row with its text (`EVIDENCE_TEXT_FIELDS`) only when it was given
 * through the evidence's formal gate (`evidenceModelPointers`); otherwise its own record alone (`EVIDENCE_RECORD_FIELDS`,
 * free-text values withheld: `stableValue`), the text fields and the Run that wrote them null, and `text_withheld`
 * saying the text stayed on the card.
 */
export function evidenceModelRow(row: unknown): unknown {
  const value = record(row);
  if (!value) return row;
  const { [EVIDENCE_MODEL_INPUTS]: _inputs, ...rest } = value;
  const inputs = modelInputs(value);
  if (inputs) return attributedBatch(withoutObservations(rest), inputs);
  const own: Record<string, unknown> = Object.fromEntries(
    EVIDENCE_RECORD_FIELDS.filter(field => field in rest).map(field => [field, stableValue(field, rest[field])]));
  // The origin's id is kept only beside a type naming a resource the server reads; with a withheld, unknown or
  // free type (`manual`) the id is any writer's string, withheld with the text.
  if ("source_object_id" in own && !originType(own.source_object_type)) own.source_object_id = null;
  return {
    ...own,
    ...Object.fromEntries(EVIDENCE_TEXT_FIELDS.map(field => [field, null])),
    created_by_run_id: null,
    text_withheld: true,
  };
}

/**
 * The metadata the row's text is given with, less what later writers appended to it (`evidence_observations`): the
 * canonical upsert (`evidenceIdentity.ts`) keeps the first writer's record and appends each later observation of the
 * same item and hash — another Run, its Artifact, snapshot and metadata — which the evidence's lineage does not carry,
 * so the model's copy omits them; the first writer's own fields stay at the top level. The browser card keeps them.
 */
function withoutObservations(row: Record<string, unknown>): Record<string, unknown> {
  const metadata = record(row.metadata_json);
  if (!metadata || !("evidence_observations" in metadata)) return row;
  const { evidence_observations: _observations, ...own } = metadata;
  return { ...row, metadata_json: own };
}

/**
 * The first writer's batch record (`input_item_ids`, `input_evidence_ids`) naming only what its writing Run
 * (`created_by_run_id`) was given in its frozen prompt batch and the release attributed beside the row
 * (`attributedBatchMetadata`), never an upstream Run's input its closure also carries: Source post-processing wrote, before the prompt
 * batch was recorded there, the whole batch the candidate prefilter took from — items and evidence never sent to the
 * model, possibly private to another reader.
 */
function attributedBatch(row: Record<string, unknown>, inputs: RunModelInputs): Record<string, unknown> {
  const writer = typeof row.created_by_run_id === "string" ? row.created_by_run_id : null;
  return "metadata_json" in row ? { ...row, metadata_json: attributedBatchMetadata(row.metadata_json, inputs, writer) } : row;
}

/** Everything a read of evidence DTOs (`sources.evidence.list`, `sources.evidence.get`) needs for the model. */
export const evidenceModel = {
  modelBody: annotateEvidenceModelInputs,
  pointers: (row: unknown) => evidenceModelPointers(row),
  sourceGates: (row: unknown) => evidenceModelGates(row),
  modelRow: (row: unknown) => evidenceModelRow(row),
  modelWithoutBody: (row: unknown) => evidenceWithoutText(row),
};
