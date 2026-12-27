import {
  dateIso,
  numberValue,
  objectValue,
  optionalObject,
  stringArray,
} from "../routeUtils/common.js";
import type {
  ClaimRow,
  ClaimSourceRow,
  KnowledgeItemRow,
  NoteCollectionRow,
  NoteRow,
  NoteSummaryRow,
  ObjectRelationRow,
  SourceRow,
} from "./knowledgeRepositoryRows.js";
import { isKnowledgeRetrievalProjectedRelation } from "./retrievalObjectTypes.js";
import { isContentOwner } from "../access/contentAccessPolicy.js";
import { bodyWithheld, type ContentAccessLevel, type WithAccessLevel } from "../access/contentAccessTypes.js";

function isSummaryOnly(row: { effective_access_level: ContentAccessLevel }): boolean {
  return bodyWithheld(row.effective_access_level);
}

export function knowledgeSummaryOut(row: WithAccessLevel<KnowledgeItemRow>): Record<string, unknown> {
  const summaryOnly = isSummaryOnly(row);
  return {
    id: row.id,
    space_id: row.space_id,
    project_id: row.project_id,
    project_folder_id: row.project_folder_id,
    focus_area_id: row.focus_area_id,
    knowledge_kind: row.knowledge_kind,
    slug: row.slug,
    title: row.title,
    content_preview: summaryOnly ? row.excerpt : row.excerpt ?? (row.plain_text ?? row.content).slice(0, 280),
    excerpt: row.excerpt,
    status: row.status,
    visibility: row.visibility,
    verification_status: row.verification_status,
    reflection_status: row.reflection_status,
    tags: stringArray(row.tags_json),
    confidence: row.confidence,
    version: numberValue(row.version) ?? 1,
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

export function knowledgeItemOut(row: WithAccessLevel<KnowledgeItemRow>, sourceRefs: Record<string, unknown>[]): Record<string, unknown> {
  const summaryOnly = isSummaryOnly(row);
  return {
    ...knowledgeSummaryOut(row),
    root_item_id: row.root_item_id,
    supersedes_item_id: row.supersedes_item_id,
    redirect_to_item_id: row.redirect_to_item_id,
    aliases: stringArray(row.aliases_json),
    content: summaryOnly ? null : row.content,
    content_json: summaryOnly ? null : optionalObject(row.content_json),
    content_format: row.content_format,
    content_schema_version: numberValue(row.content_schema_version) ?? 1,
    plain_text: summaryOnly ? null : row.plain_text,
    // A source ref's evidence carries an excerpt of the item's own content.
    source_refs: summaryOnly ? sourceRefs.map(({ evidence_json: _evidence, ...ref }) => ref) : sourceRefs,
    pinned_source_ref: optionalObject(row.pinned_source_ref_json),
    owner_user_id: row.owner_user_id,
    created_by_user_id: row.created_by_user_id,
    created_by_agent_id: row.created_by_agent_id,
    created_by_run_id: row.created_by_run_id,
    created_from_proposal_id: row.created_from_proposal_id,
    approved_by_user_id: row.approved_by_user_id,
    created_at: dateIso(row.created_at),
    archived_at: dateIso(row.archived_at),
    deprecated_at: dateIso(row.deprecated_at),
  };
}

export function claimSummaryOut(row: WithAccessLevel<ClaimRow>): Record<string, unknown> {
  const summaryOnly = isSummaryOnly(row);
  return {
    id: row.id,
    space_id: row.space_id,
    subject_object_id: row.subject_object_id,
    subject_text: summaryOnly ? null : row.subject_text,
    claim_kind: row.claim_kind,
    claim_text: summaryOnly ? null : row.claim_text,
    // An unsalted hash of the normalized text confirms a guessed body, so it
    // is withheld with the body, as a note's `content_hash` is.
    normalized_claim_hash: summaryOnly ? null : row.normalized_claim_hash,
    confidence: row.confidence,
    confidence_method: row.confidence_method,
    resolution_state: row.resolution_state,
    status: row.status,
    visibility: row.visibility,
    title: row.title,
    excerpt: row.excerpt,
    primary_project_id: row.primary_project_id,
    project_folder_id: row.project_folder_id,
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

export function claimOut(row: WithAccessLevel<ClaimRow>, sources: Record<string, unknown>[]): Record<string, unknown> {
  return {
    ...claimSummaryOut(row),
    holder_object_id: row.holder_object_id,
    holder_type: row.holder_type,
    holder_id: row.holder_id,
    valid_from: dateIso(row.valid_from),
    valid_until: dateIso(row.valid_until),
    observed_at: dateIso(row.observed_at),
    metadata: isSummaryOnly(row) ? {} : objectValue(row.metadata_json),
    sources,
    owner_user_id: row.owner_user_id,
    created_by_user_id: row.created_by_user_id,
    created_by_agent_id: row.created_by_agent_id,
    created_by_run_id: row.created_by_run_id,
    created_from_proposal_id: row.created_from_proposal_id,
    approved_by_user_id: row.approved_by_user_id,
    created_at: dateIso(row.created_at),
    archived_at: dateIso(row.archived_at),
  };
}

/** A claim's evidence row; a summary-level reader of the claim is withheld its quote. */
export function claimSourceOut(row: ClaimSourceRow, withheld: boolean): Record<string, unknown> {
  const out = normalizeDates({ ...row });
  delete out.source_policy_snapshot_json;
  delete out.metadata_json;
  return {
    ...out,
    locator: withheld ? null : out.locator,
    quote_excerpt: withheld ? null : out.quote_excerpt,
    source_policy_snapshot: objectValue(row.source_policy_snapshot_json),
    metadata: withheld ? {} : objectValue(row.metadata_json),
  };
}

export function objectRelationOut(row: ObjectRelationRow): Record<string, unknown> {
  const out = normalizeDates({ ...row });
  delete out.from_object_type;
  delete out.to_object_type;
  delete out.metadata_json;
  return {
    ...out,
    retrieval_projected: isKnowledgeRetrievalProjectedRelation(row.from_object_type, row.to_object_type),
    metadata: objectValue(row.metadata_json),
  };
}

export function sourceSummaryOut(row: SourceRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    source_type: row.source_type,
    title: row.title,
    uri: row.uri,
    status: row.status,
    source_activity_id: row.source_activity_id,
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
  };
}

export function sourceOut(row: WithAccessLevel<SourceRow>): Record<string, unknown> {
  const summaryOnly = isSummaryOnly(row);
  return {
    ...sourceSummaryOut(row),
    content_ref: summaryOnly ? null : row.content_ref,
    raw_text: summaryOnly ? null : row.raw_text,
    summary: row.summary,
    metadata: summaryOnly ? {} : objectValue(row.metadata_json),
    created_by_user_id: row.created_by_user_id,
  };
}

/**
 * A Source record as its detail reads return it: `lineage_withheld` says its
 * body was withheld for its Source lineage, so the read was not recorded as a
 * detail read (`knowledge.sources.get`'s receipt says the same).
 */
export function sourceRecordOut(row: WithAccessLevel<SourceRow> & { lineage_withheld: boolean }): Record<string, unknown> {
  return { ...sourceOut(row), lineage_withheld: row.lineage_withheld };
}

/**
 * Every folder the note is placed in, in placement order. A note with no
 * placement (nothing has filed it yet) has an empty list, not a null folder.
 */
function notePlacementsOut(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const row = entry as { collection_id?: unknown; sort_order?: unknown };
    return typeof row?.collection_id === "string"
      ? [{ collection_id: row.collection_id, sort_order: numberValue(row.sort_order) ?? 0 }]
      : [];
  });
}

export function noteSummaryOut(row: WithAccessLevel<NoteSummaryRow>): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    title: row.title,
    excerpt: row.excerpt,
    status: row.status,
    content_format: row.content_format,
    primary_project_id: row.primary_project_id,
    focus_area_id: row.focus_area_id,
    project_role: row.project_role,
    role_project_id: row.role_project_id,
    placements: notePlacementsOut(row.placements),
    version: numberValue(row.version) ?? 1,
    can_read_content: !isSummaryOnly(row),
    // A hash confirms a guessed body, so it is withheld with the body.
    content_hash: isSummaryOnly(row) ? null : row.content_hash,
    updated_by_user_id: row.updated_by_user_id,
    updated_by_run_id: row.updated_by_run_id,
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
    deleted_at: dateIso(row.deleted_at),
  };
}

export function noteOut(row: WithAccessLevel<NoteRow>, viewerUserId: string): Record<string, unknown> {
  const summaryOnly = isSummaryOnly(row);
  return {
    ...noteSummaryOut(row),
    display_mode: row.display_mode ?? null,
    type_display_mode: row.type_display_mode ?? null,
    content_json: summaryOnly ? null : optionalObject(row.content_json),
    content_schema_version: numberValue(row.content_schema_version) ?? 1,
    plain_text: summaryOnly ? null : row.plain_text,
    created_from_activity_id: row.created_from_activity_id,
    created_by_user_id: row.created_by_user_id,
    current_user_can_classify: row.owner_user_id === null || row.owner_user_id === viewerUserId,
    archived_at: dateIso(row.archived_at),
    restore_status: row.status_before_trash === "archived" ? "archived" : "active",
  };
}

export function noteCollectionOut(row: NoteCollectionRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    parent_id: row.parent_id,
    name: row.name,
    system_role: row.system_role,
    sort_order: numberValue(row.sort_order) ?? 0,
    is_system: row.is_system,
    is_hidden: row.is_hidden,
    project_id: row.project_id,
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
  };
}

export function normalizeDates(row: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(row)) {
    if (key.endsWith("_at")) row[key] = dateIso(row[key]);
  }
  return row;
}

export function canMutateKnowledge(row: KnowledgeItemRow, userId: string): boolean {
  return isContentOwner(row, userId);
}

export function canMutateClaim(row: ClaimRow, userId: string): boolean {
  return isContentOwner(row, userId);
}

