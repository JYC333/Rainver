import { proposalChosenOnCard } from "./cardChoice.js";
import { FILE_SHARE_PROPOSAL, FileShareProposalPayloadSchema, INFORMATION_FOLLOW_PROPOSAL, InformationFollowProposalPayloadSchema, type ProposalOut } from "@rainver/protocol";
import { isProvenanceSourceType } from "../ontology/entities.js";
import { proposalTitleParts } from "./titleParts.js";
import { objectValue, isoOrNull, dateOrNull, numberValue } from "../routeUtils/values.js";

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

export interface ProposalRow {
  id: string;
  space_id: string;
  created_by_user_id: string | null;
  owner_user_id: string | null;
  project_folder_id: string | null;
  created_by_run_id: string | null;
  proposal_type: string;
  status: string;
  risk_level: string;
  urgency: string;
  preview: boolean;
  title: string;
  payload_json: unknown;
  rationale: string | null;
  visibility: string;
  access_level: string;
  review_deadline: unknown;
  expires_at: unknown;
  created_at: unknown;
  reviewed_at: unknown;
  project_id: string | null;
  egress_approval_id: string | null;
  egress_approval_status: string | null;
}

export function proposalToOut(row: ProposalRow, now: Date): ProposalOut {
  const payload = objectValue(row.payload_json);
  const provenanceEntries = provenanceEntriesFromPayload(payload);
  const requiredApprover = stringValue(payload.required_approver_user_id)
    ?? stringValue(payload.granting_user_id);
  const codePatchFields = codePatchProposalFields(row.proposal_type, payload);
  return {
    id: row.id,
    space_id: row.space_id,
    user_id: row.created_by_user_id ?? "",
    project_folder_id: row.project_folder_id,
    source_session_id: stringValue(payload.source_session_id),
    source_task_id: stringValue(payload.source_task_id),
    source_run_id: sourceRunId(payload),
    created_by_run_id: row.created_by_run_id,
    proposal_type: row.proposal_type,
    target_scope: stringValue(payload.target_scope) ?? "",
    target_namespace: stringValue(payload.target_namespace) ?? "",
    memory_type: stringValue(payload.memory_type) ?? "",
    proposed_title: row.title,
    title_parts: proposalTitleParts(row.proposal_type, payload),
    proposed_content: stringValue(payload.proposed_content) ?? "",
    rationale: row.rationale ?? "",
    status: row.status,
    risk_level: row.risk_level,
    urgency: row.urgency,
    visibility: row.visibility,
    preview: Boolean(row.preview),
    review_deadline: isoOrNull(row.review_deadline),
    expires_at: isoOrNull(row.expires_at),
    expired: proposalExpired(row, now),
    created_at: isoOrNull(row.created_at) ?? new Date(0).toISOString(),
    decided_at: isoOrNull(row.reviewed_at),
    resulting_memory_id: stringValue(payload.resulting_memory_id),
    // The row's owner is canonical (the private card's owner, which Gmail cards and every access check use); a payload
    // field is only the fallback older proposals carried, and strict payloads (Gmail) have none.
    owner_user_id: row.owner_user_id ?? stringValue(payload.owner_user_id),
    subject_user_id: stringValue(payload.subject_user_id),
    sensitivity_level: stringValue(payload.sensitivity_level),
    access_level: typeof payload.access_level === "string"
      ? payload.access_level
      : typeof payload.target_access_level === "string"
        ? payload.target_access_level
        : null,
    provenance_entries: provenanceEntries.length > 0 ? provenanceEntries : null,
    source_activity_id: sourceActivityId(payload, provenanceEntries),
    grant_id: stringValue(payload.grant_id),
    required_approver_user_id: requiredApprover,
    required_approver_user_ids: stringArray(payload.required_egress_approver_user_ids),
    requires_approval_type: stringValue(payload.requires_approval_type),
    egress_approval_status: row.egress_approval_status,
    egress_approval_id: row.egress_approval_id,
    project_id: row.project_id,
    target_memory_id: stringValue(payload.target_memory_id),
    ...operatorRevision(row.proposal_type, payload),
    ...(proposalChosenOnCard(row.proposal_type, payload) ? { chosen_on_card: true } : {}),
    ...informationFollowCard(row.proposal_type, payload),
    ...fileShareCard(row.proposal_type, payload),
    ...codePatchFields,
  };
}

/** An owner-only Information follow card's details (only its owner reads the private Proposal). Malformed: none. */
function informationFollowCard(proposalType: string, payload: Record<string, unknown>): Pick<ProposalOut, "information_follow"> {
  if (proposalType !== INFORMATION_FOLLOW_PROPOSAL) return {};
  const parsed = InformationFollowProposalPayloadSchema.safeParse(payload);
  if (!parsed.success) return {};
  // The executor binding and similar-set digests are server-only.
  const { proposal_type: _type, action_id: _action, executor_binding: _binding, similar_here_digest: _similar, ...card } = parsed.data;
  return { information_follow: card };
}

/** Which file an owner-only share card is about; its Proposal title names only the Project. */
function fileShareCard(proposalType: string, payload: Record<string, unknown>): Pick<ProposalOut, "file_share"> {
  if (proposalType !== FILE_SHARE_PROPOSAL) return {};
  const parsed = FileShareProposalPayloadSchema.safeParse(payload);
  if (!parsed.success) return {};
  const { title, file_name, project_name } = parsed.data;
  return { file_share: { title, file_name, project_name } };
}

/** Whether a maintenance update still waits for the person's revision. */
function operatorRevision(
  proposalType: string,
  payload: Record<string, unknown>,
): Pick<ProposalOut, "operator_revision"> {
  if (proposalType !== "memory_update" || payload.requires_operator_edit !== true) return {};
  const edit = objectValue(payload.operator_edit);
  return {
    operator_revision: {
      edited_by_user_id: stringValue(edit.edited_by_user_id),
      edited_at: stringValue(edit.edited_at),
    },
  };
}

function proposalExpired(row: ProposalRow, now: Date): boolean {
  if (row.status !== "pending" || !row.expires_at) return false;
  const expiresAt = dateOrNull(row.expires_at);
  return expiresAt ? expiresAt.getTime() < now.getTime() : false;
}

/**
 * The provenance a Proposal DTO shows (`provenance`): its payload's entries, then those its legacy origin fields
 * name (`source_activity_id`, `source_run_id`, `source_memory_id`, `derived_from_memory_id`), each normalized and
 * once. The model projection attributes the same list (`proposalModelProjection.ts`).
 */
export function provenanceEntriesFromPayload(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const add = (entry: Record<string, unknown> | null): void => {
    if (!entry) return;
    const key = `${entry.source_type}:${entry.source_id}:${entry.source_trust ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(entry);
  };

  if (Array.isArray(payload.provenance_entries)) {
    for (const item of payload.provenance_entries) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        add(normalizeProvenance(item as Record<string, unknown>));
      }
    }
  }

  const activityId = stringValue(payload.source_activity_id);
  if (activityId) {
    const evidence: Record<string, unknown> = {};
    if (payload.source_evidence !== undefined && payload.source_evidence !== null) {
      evidence.note = String(payload.source_evidence);
    }
    add(normalizeProvenance({
      source_type: "activity",
      source_id: activityId,
      source_trust: payload.activity_source_trust,
      evidence_json: Object.keys(evidence).length > 0 ? evidence : undefined,
    }));
  }

  const runId = stringValue(payload.source_run_id);
  if (runId) {
    add(normalizeProvenance({
      source_type: "run",
      source_id: runId,
      source_trust: "internal_system",
      evidence_json: { from_payload: "source_run_id" },
    }));
  }

  for (const key of ["source_memory_id", "derived_from_memory_id"]) {
    const memoryId = stringValue(payload[key]);
    if (memoryId) {
      add(normalizeProvenance({
        source_type: "memory",
        source_id: memoryId,
        source_trust: payload.memory_source_trust,
      }));
    }
  }

  return merged;
}

const SOURCE_TRUST_VALUES = new Set([
  "user_confirmed",
  "internal_system",
  "trusted_external",
  "untrusted_external",
  "agent_inferred",
]);

function normalizeProvenance(raw: Record<string, unknown>): Record<string, unknown> | null {
  const sourceType = stringValue(raw.source_type);
  const sourceId = stringValue(raw.source_id);
  if (!sourceType || !sourceId || !isProvenanceSourceType(sourceType)) return null;
  const out: Record<string, unknown> = { source_type: sourceType, source_id: sourceId };
  const trust = stringValue(raw.source_trust);
  if (trust && SOURCE_TRUST_VALUES.has(trust)) out.source_trust = trust;
  if (raw.evidence_json && typeof raw.evidence_json === "object" && !Array.isArray(raw.evidence_json)) {
    out.evidence_json = raw.evidence_json;
  }
  return out;
}

function sourceRunId(payload: Record<string, unknown>): string | null {
  const direct = stringValue(payload.source_run_id);
  if (direct) return direct;
  for (const entry of provenanceEntriesFromPayload(payload)) {
    if (entry.source_type === "run") return stringValue(entry.source_id);
  }
  return null;
}

function sourceActivityId(
  payload: Record<string, unknown>,
  provenanceEntries: Array<Record<string, unknown>>,
): string | null {
  const direct = stringValue(payload.source_activity_id);
  if (direct) return direct;
  for (const entry of provenanceEntries) {
    if (entry.source_type === "activity") return stringValue(entry.source_id);
  }
  return null;
}

function codePatchProposalFields(
  proposalType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (proposalType !== "code_patch") return {};
  const skippedChanges = arrayOfRecords(payload.skipped_changes)
    ?? arrayOfRecords(payload.skipped)
    ?? [];
  return {
    incomplete_patch: payload.incomplete_patch === true,
    skipped_changes: skippedChanges,
    skipped_count: numberValue(payload.skipped_count) ?? skippedChanges.length,
  };
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(value)) return null;
  return value.filter((item): item is Record<string, unknown> => (
    item !== null && typeof item === "object" && !Array.isArray(item)
  ));
}

function stringValue(value: unknown): string | null {
  if (typeof value === "string" && value.length > 0) return value;
  return null;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))].sort();
}
