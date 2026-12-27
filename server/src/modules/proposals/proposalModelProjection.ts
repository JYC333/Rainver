import type { Queryable } from "../routeUtils/common.js";
import { PROVENANCE_EDGE } from "../retrieval/objectLineageRead.js";
import { provenanceAndRunsModelInputs } from "../runs/runModelClosure.js";
import { postProcessingArtifactWriters } from "../runs/postProcessingWriters.js";
import { provenanceEntriesFromPayload } from "./rowProjection.js";
import type { RunModelInputs } from "../runs/runModelProjection.js";
import { canonicalResourceType, pointerAt, type DeliveredSourceGate, type ReadPointer } from "../systemActions/personReadEntry.js";
import { optionalObject, optionalString } from "../routeUtils/values.js";

/**
 * Where the model channel keeps, on a browser Proposal row, what its title, summary, rationale and provenance were
 * derived from (`annotateProposalModelInputs`): `{ pointers, gates }`, or null when that cannot be shown. Only the
 * model path writes it; `proposalModelRow` never delivers it and the browser route never sees it.
 */
const PROPOSAL_MODEL_INPUTS = "model_inputs";

/**
 * What the model receives of a Proposal whose text it may not receive: what the Proposal is, where it stands and
 * whom it waits on — never its title, summary, rationale, provenance, target namespace or patch. Every field is an
 * id, a stable code, a flag or a time the Proposal's own row holds.
 */
const PROPOSAL_METADATA_FIELDS = [
  "id", "space_id", "user_id", "project_folder_id", "project_id", "source_session_id", "source_task_id", "source_run_id",
  "created_by_run_id", "proposal_type", "status", "risk_level", "urgency", "visibility", "preview", "review_deadline",
  "expires_at", "expired", "created_at", "decided_at", "resulting_memory_id", "owner_user_id", "subject_user_id",
  "target_memory_id", "grant_id", "required_approver_user_id", "required_approver_user_ids", "requires_approval_type",
  "egress_approval_status", "egress_approval_id", "operator_revision", "chosen_on_card", "code_patch_decision",
] as const;

/** The Proposal rows of a body: a page's items, or the one Proposal. */
function proposalRows(body: unknown): Array<Record<string, unknown>> {
  const items = optionalObject(body)?.items;
  if (Array.isArray(items)) return items.flatMap(item => optionalObject(item) ? [item as Record<string, unknown>] : []);
  const one = optionalObject(body);
  return one ? [one] : [];
}

/** The payload readers of report-derived and legacy definition Proposals, loaded where they are used, as the
 * Proposal repository loads them (`retrieval` sits above `proposals` in the import graph). */
type OriginReaders = Pick<typeof import("../retrieval/proposalReportRelease.js"), "proposalReportDependencies">
  & Pick<typeof import("../projects/legacyDefinitionRelease.js"), "legacyDefinitionCitations">;

/**
 * What a stored Proposal's text was derived from, by the formal records its writer kept, or null when any of them
 * cannot be read as one: the report Artifacts a report-derived Proposal repeats (`proposalReportDependencies`, each
 * through the Artifact's own read gate), the objects a legacy definition Proposal's Brief cites
 * (`legacyDefinitionCitations`), its provenance as the browser DTO shows it (`provenanceEntriesFromPayload`: the
 * payload's entries and its legacy `source_activity_id`, `source_run_id`, `source_memory_id` and
 * `derived_from_memory_id`) — a Run as the Run's own output, every other object directly (`direct`, by its
 * canonical lineage type, judged by `directProvenanceModelInputs`), a type with no read gate (a person's
 * confirmation, outside material) unattributable — and the Runs that wrote it (`created_by_run_id`). A Proposal
 * with none of them — a person's own, or one a writer kept no origin of — cannot be attributed: its text is not
 * given at all.
 */
function proposalOrigins(
  proposal: { proposal_type: string; payload_json: unknown; created_by_run_id: string | null },
  { proposalReportDependencies, legacyDefinitionCitations }: OriginReaders,
): { pointers: ReadPointer[]; direct: Array<{ resource_type: string; id: string }>; runs: string[] } | null {
  const payload = optionalObject(proposal.payload_json) ?? {};
  const pointers: ReadPointer[] = [];
  const direct: Array<{ resource_type: string; id: string }> = [];
  const runs: string[] = [];
  const reports = proposalReportDependencies(proposal.proposal_type, proposal.payload_json);
  if (reports?.malformed) return null;
  for (const id of reports?.artifactIds ?? []) pointers.push({ resource_type: "artifact", id, ownGate: true, input: true });
  const cited = legacyDefinitionCitations(proposal.proposal_type, proposal.payload_json);
  if (cited === null) return null;
  for (const ref of cited ?? []) pointers.push({ ...ref, input: true });
  // A stored entry the browser would drop or cannot be read as one leaves the text unattributed.
  if (payload.provenance_entries !== undefined && payload.provenance_entries !== null) {
    if (!Array.isArray(payload.provenance_entries)) return null;
    for (const entry of payload.provenance_entries) {
      const type = optionalString(optionalObject(entry)?.source_type), id = optionalString(optionalObject(entry)?.source_id);
      if (!type || !id || !Object.hasOwn(PROVENANCE_EDGE, type)) return null;
    }
  }
  if (payload.source_run_id !== undefined && payload.source_run_id !== null && !optionalString(payload.source_run_id)) return null;
  for (const entry of provenanceEntriesFromPayload(payload)) {
    const type = optionalString(entry.source_type), id = optionalString(entry.source_id);
    if (!type || !id || !Object.hasOwn(PROVENANCE_EDGE, type)) return null;
    if (type === "run") runs.push(id);
    else if (DOMAIN_PROVENANCE.has(type)) direct.push({ resource_type: type, id });
    else if (PROVENANCE_EDGE[type]) direct.push({ resource_type: canonicalResourceType(PROVENANCE_EDGE[type]!), id });
    else return null;
  }
  if (proposal.created_by_run_id) runs.push(proposal.created_by_run_id);
  if (!pointers.length && !direct.length && !runs.length) return null;
  return { pointers, direct, runs };
}

/** Provenance types whose model release uses their domain's own full-content gate. */
const DOMAIN_PROVENANCE = new Set(["activity", "proposal", "imported_session"]);

/** Each object once: carried through its own read gate when any origin delivered it so. */
function uniquePointers(pointers: readonly ReadPointer[]): ReadPointer[] {
  const out = new Map<string, ReadPointer>();
  for (const pointer of pointers) {
    const key = JSON.stringify([pointer.resource_type, pointer.id]);
    const seen = out.get(key);
    out.set(key, seen && !pointer.ownGate ? seen : { ...seen, ...pointer, ...(seen?.ownGate || pointer.ownGate ? { ownGate: true } : {}) });
  }
  return [...out.values()];
}

/**
 * The model path's step before Proposal rows are judged (`PersonReadEntry.modelBody`): records on each browser row
 * the closure of what its text was derived from (`PROPOSAL_MODEL_INPUTS`), read as the person over the same
 * connection, or null when it cannot be shown — a row whose text the browser already withholds
 * (`proposalDisplayWithheld`), one without an origin, one whose Run is not the reader's in full or whose Run's own
 * inputs cannot be shown (`runOutputModelInputs`). The browser route never runs this; its body is unchanged.
 */
export async function annotateProposalModelInputs(db: Queryable, identity: { spaceId: string; userId: string }, body: unknown): Promise<unknown> {
  await annotateRows(db, identity, proposalRows(body));
  return body;
}

async function annotateRows(db: Queryable, identity: { spaceId: string; userId: string }, rows: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  const { proposalDisplayWithheld, proposalReportDependencies } = await import("../retrieval/proposalReportRelease.js");
  const { legacyDefinitionCitations } = await import("../projects/legacyDefinitionRelease.js");
  // One after another: the read may run on one transaction's connection.
  for (const row of rows) {
    const id = optionalString(row.id);
    const stored = id ? (await db.query<{ proposal_type: string; payload_json: unknown; created_by_run_id: string | null }>(
      "SELECT proposal_type, payload_json, created_by_run_id FROM proposals WHERE space_id=$1 AND id=$2", [identity.spaceId, id],
    )).rows[0] : undefined;
    const origins = stored && !(await proposalDisplayWithheld(db, identity, stored)) ? proposalOrigins(stored, { proposalReportDependencies, legacyDefinitionCitations }) : null;
    // A report Artifact a Source post-processing Run wrote is that Run's output: the Run joins the writers' closure.
    const writers = origins ? [...(await postProcessingArtifactWriters(db, identity.spaceId,
      origins.pointers.filter(pointer => pointer.resource_type === "artifact").map(pointer => pointer.id))).values()] : [];
    // The direct provenance's producing Runs, the signing Run and the report writers: one walk under one budget.
    const closure = origins ? await provenanceAndRunsModelInputs(db, identity, origins.direct, [...origins.runs, ...writers]) : null;
    row[PROPOSAL_MODEL_INPUTS] = origins && closure
      ? { pointers: uniquePointers([...origins.pointers, ...closure.pointers]), gates: closure.gates } satisfies RunModelInputs
      : null;
  }
}

function modelInputs(row: Record<string, unknown>): RunModelInputs | null {
  const inputs = optionalObject(row[PROPOSAL_MODEL_INPUTS]);
  return inputs && Array.isArray(inputs.pointers) && Array.isArray(inputs.gates) ? inputs as unknown as RunModelInputs : null;
}

/**
 * The pointers of a Proposal row the model receives: the Proposal, and — when its text is carried — every object
 * that text was derived from, each judged and attributed by the release like any other content (`input`: carried,
 * never the row's root). A row whose text is not carried names only the Proposal, whose own record carries no
 * Source content.
 */
export function proposalModelPointers(row: unknown): Array<ReadPointer | null> {
  const value = optionalObject(row);
  const self = pointerAt("proposal", value);
  if (!value || !self) return [null];
  return [self, ...modelInputs(value)?.pointers ?? []];
}

/** How the row delivers the Source items its text was derived from (a writing Run's own reads, in full). */
export function proposalModelGates(row: unknown): DeliveredSourceGate[] {
  const value = optionalObject(row);
  return value ? modelInputs(value)?.gates ?? [] : [];
}

/** The browser row when the release refuses what its text was derived from: its own record alone. */
export function proposalWithoutBody(row: unknown): unknown {
  const value = optionalObject(row);
  return value ? { ...value, [PROPOSAL_MODEL_INPUTS]: null } : row;
}

/**
 * The model's copy of a browser Proposal row: the whole Proposal when its text was attributed
 * (`proposalModelPointers`), otherwise `PROPOSAL_METADATA_FIELDS` alone with `body_withheld` saying its text stayed
 * on the card.
 */
export function proposalModelRow(row: unknown): unknown {
  const value = optionalObject(row);
  if (!value) return row;
  if (modelInputs(value)) {
    const { [PROPOSAL_MODEL_INPUTS]: _inputs, ...out } = value;
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const field of PROPOSAL_METADATA_FIELDS) if (field in value) out[field] = value[field];
  return { ...out, body_withheld: true };
}

/** Everything a read of Proposal DTOs (`proposals.list`, `proposals.get`, `runs.proposals`) needs for the model. */
export const proposalModel = {
  modelBody: annotateProposalModelInputs,
  pointers: (row: unknown) => proposalModelPointers(row),
  sourceGates: (row: unknown) => proposalModelGates(row),
  modelWithoutBody: (row: unknown) => proposalWithoutBody(row),
  // The reduction names the Proposal alone: a row whose origins cannot be attributed keeps its reviewed metadata.
  reducesUnverifiable: true as const,
  modelRow: (row: unknown) => proposalModelRow(row),
};

/** The Proposal a Task's Proposal link carries (`tasks.proposals`: `{ proposal_id, proposal: { id, title, ... } }`). */
const linkedProposal = (row: unknown) => optionalObject(optionalObject(row)?.proposal);
const withLinkedProposal = (row: unknown, proposal: unknown) => ({ ...optionalObject(row), proposal });

/**
 * The same projection for a Task's Proposal links (`tasks.proposals`), whose rows carry the linked Proposal's title:
 * the link's Proposal is annotated, attributed and projected as a Proposal row is (`proposalModel`), and the link's
 * own fields (its Task, role and time) pass as they are. The browser body is unchanged.
 */
export const linkedProposalModel = {
  modelBody: async (db: Queryable, identity: { spaceId: string; userId: string }, body: unknown) => {
    const items = optionalObject(body)?.items;
    await annotateRows(db, identity, (Array.isArray(items) ? items as unknown[] : []).flatMap((item): Array<Record<string, unknown>> => { const proposal = linkedProposal(item); return proposal ? [proposal] : []; }));
    return body;
  },
  /** The Proposal's own pointers (with its text's inputs when attributed), beside the link's. */
  proposalPointers: (row: unknown) => proposalModelPointers(linkedProposal(row)),
  sourceGates: (row: unknown) => proposalModelGates(linkedProposal(row)),
  modelWithoutBody: (row: unknown) => linkedProposal(row) ? withLinkedProposal(row, proposalWithoutBody(linkedProposal(row))) : row,
  modelRow: (row: unknown) => linkedProposal(row) ? withLinkedProposal(row, proposalModelRow(linkedProposal(row))) : row,
};
