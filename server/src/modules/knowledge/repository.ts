import type { StoredNoteProperty } from "@rainver/protocol";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { noteCreationDefaults } from "./noteWriter.js";
import { normalizeNoteTag } from "./noteBodyIndex.js";
import { asNoteAgentReader, publicToAgentsNoteSql } from "../access/noteAgentPrivacy.js";
import { invalid as invalidNoteBody } from "./noteBodyValidation.js";
import { recyclePurgedNoteFiles } from "../files/noteUses.js";
import { bindFolderHome, lockFolderOfHome, moveNoteIntoOwnFolder, moveNotesOutOfFolder, nameFolderAfterHome, placeAfterFolder, readableFolderHomes } from "./noteFolderHomes.js";
import { noteOrganizerSpaces, noteOrganizerState } from "./noteOrganizerState.js";
import type { MyNotesFolderCounts, MyNotesOrganizer, MyNotesFolder, MyNotesPlace, MyNoteTarget } from "@rainver/protocol";
import { NOTE_RELATION_LIMIT, noteCitationPaths, noteRelationProjection, inquiryCitationPattern, roomCitationPattern, matchesCitationPath } from "./noteRelationGraph.js";
import { escapeBacklinkRegex, findNoteBlockBacklinks } from "./noteBlockBacklinks.js";
import { readerOriginalContainsSelection } from "../reader/repository.js";
import { assertArtifactReadable, assertDocumentReadable, readableArtifactCitationTitles, readableSourceItemsForDocument } from "../reader/documentAccess.js";
import { recordNoteSourceItemLineage } from "./noteSourceLineage.js";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { readableClaimSourceRows, readableKnowledgeSourceRefs } from "./claimEvidenceAccess.js";
import { readableRelationRows } from "./relationAccess.js";
import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import { MY_NOTES_PAGE_SIZE, type MyNotesPage, type MyNotesQuery, type MyNoteRow, NOTE_QUERY_RESULT_LIMIT, type NoteQueryRequest, type NoteQueryResult } from "@rainver/protocol";
import type { GraphProjectionNode, NoteBlockReference, NoteBlockReferenceRead } from "@rainver/protocol";
import { citationCandidates, myNoteGraph } from "./myNoteGraph.js";
import { markdownToPm, normalizePmText, pmBlockText } from "./noteDocument.js";
import type { MyNoteGraphQuery, MyNotePreviewQuery } from "@rainver/protocol";
import { referencedBlock, stripNoteAtomPayloads, withReadingExcerpt } from "./noteBlockReferences.js";
import { AffiliationDateSchema, affiliationDatesInOrder } from "@rainver/protocol";
import {AffiliationArchiveDateError, KnowledgeProfileValidationError} from './knowledgeObjectErrors.js';
import {NoteObjectError} from './noteObjectErrors.js';
import {assertProjectWriterForMutation,canWriteProject} from '../projects/access.js';
import {NoteMutationConflict} from './noteControlErrors.js';
import {NoteLinkRefusal} from './noteLinkErrors.js';
import { PgOntologyRepository } from "../ontology/repository.js";
import { assertEvidenceableObjectType } from "../ontology/validation.js";
import { hasDeclaration } from "../ontology/linkTypes.js";

/**
 * The link types `note_links` stores: its `ck_note_links_link_type` check
 * (`db/schema/knowledge.ts`). The registry declares more — `cites`,
 * `authored_by`, `proposes` — which belong to other relation tables, so a
 * declared type outside this set is a 422 here rather than a constraint error.
 */
const NOTE_LINK_TYPES = new Set([
  "related_to", "references", "depends_on", "part_of", "source_for", "derived_from",
  "about", "supports", "contradicts", "supersedes", "refines", "same_as", "explains",
  "prerequisite_of", "example_of", "applies_to", "summarizes", "updates",
]);
import { buildSpaceObjectInsert } from "../../db/spaceObjectWriter.js";
import {
  appendMarginalia,
  type MarginaliaInput,
  type MarginaliaProjection,
} from "./noteMarginalia.js";
import {
  accessibleProjectIds,
  assertProjectReadable,
  assertProjectWriter,
} from "../projects/access.js";
import { objectStatusScalarSql } from "../../db/objectStatusSql.js";
import { createHash, randomUUID } from "node:crypto";
import {
  bestEffortStep,
  contentAuditFailure,
  HttpError,
  countFromRow,
  dateIso,
  escapeLikePattern,
  numberValue,
  optionalObject,
  optionalString,
  page,
  requiredString,
  stringArray,
  independentPoolOrNull,
  withQueryableTransaction,
  withReadSnapshot,
  type SpaceUserIdentity,
  type Queryable,
  confidence,
} from "../routeUtils/common.js";
import { assertWritableSpaceObject, spaceObjectWriteDecisions } from "./knowledgeWriteAccess.js";
import { contentAccessLevelSql, contentReadSql, contentVisibilityParamFilterSql, roomSessionReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { bodyWithheld, type WithAccessLevel } from "../access/contentAccessTypes.js";
import { ContentAccessAuditService, recordDetailRead } from "../contentAccess/audit.js";
import { runBodyReadableSql } from "../runs/runBodyReadSql.js";
import { proposalToOut } from "../proposals/rowProjection.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import type { ProposalOut } from "@rainver/protocol";
import {
  canMutateClaim,
  canMutateKnowledge,
  claimOut,
  claimSummaryOut,
  knowledgeItemOut,
  knowledgeSummaryOut,
  normalizeDates,
  noteCollectionOut,
  noteOut,
  noteSummaryOut,
  objectRelationOut,
  sourceRecordOut,
  sourceSummaryOut,
} from "./knowledgeRepositoryMappers.js";
import {
  CLAIM_CONFIDENCE_METHODS,
  CLAIM_EVIDENCE_ROLES,
  CLAIM_FROM,
  CLAIM_KINDS,
  CLAIM_RESOLUTION_STATES,
  CLAIM_SOURCE_REF_TYPES,
  CLAIM_SOURCE_TRUST_LEVELS,
  CLAIM_STATUSES,
  CONTENT_FORMATS,
  KNOWLEDGE_ITEM_FROM,
  knowledgeItemReadableSql,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_VISIBILITIES,
  NOTE_COLLECTION_COLUMNS,
  NOTE_FROM,
  noteCollectionReadableSql,
  notePlacementsJoin,
  NOTE_STATUSES,
  OBJECT_RELATION_COLUMNS,
  SOURCE_COLUMNS,
  SOURCE_FROM,
  SOURCE_STATUSES,
  SOURCE_TYPES,
  bodyMatchSql,
  spaceObjectAccessLevelSql,
  claimColumnsWithAccess,
  knowledgeItemColumnsWithAccess,
  noteColumnsWithAccess,
  sourceColumnsWithAccess,
  type ClaimRow,
  type KnowledgeItemRow,
  type NoteCollectionRow,
  type NoteHeadRow,
  type NoteRow,
  type NoteSummaryRow,
  type ObjectRelationRow,
  type ProvenanceLinkRow,
  type SourceRow,
} from "./knowledgeRepositoryRows.js";
import {
  RetrievalProjectionService,
  type ProjectedObject,
  type RetrievalObjectType,
} from "../retrieval/index.js";
import { sourceLineageReadable, sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { knowledgeRetrievalRegistry } from "./retrievalAdapter.js";
import { embedAfterEdit } from "../retrieval/embedding/afterEdit.js";
import { isKnowledgeRetrievalObjectType } from "./retrievalObjectTypes.js";
import { ensureProjectNotesFolder, projectOwningCollection } from "./noteProjectFolders.js";
import { assertNoteEntryInvariant, lockNotesForPlacementChange } from "./notePlacementInvariant.js";
import { NOTE_PROJECT_ROLE_DEFAULT_TITLES } from "./noteProjectRoles.js";

import { listNoteRevisions as listNoteRevisionRows, type NoteContentRow } from "./noteRevisionService.js";
import {
  listSpaceObjectProjectShares,
  revokeSpaceObjectProjectShare,
} from "./spaceObjectProjectShares.js";
import {
  addNotePlacement,
  moveNoteToCollection,
  requireNoteCollectionRow,
  removeNotePlacement,
  withNoteWrites,
  type NoteInsert,
  type NoteWriteScope,
} from "./noteWriter.js";
import {
  claimCreateStatusError,
  claimResolutionStateError,
  claimStatusTransitionError,
} from "./claimStatusRules.js";
import { hashClaimText, titleFromClaimText } from "./claimText.js";

interface NoteScopeFilters {
  status: string | null;
  projectId: string | null;
  collectionId: string | null;
  collectionIds: string[] | null;
  includeProjectNotes?: boolean;
  reviewSharedNotes?: boolean;
  recallAudience?: readonly string[];
  personalPage?: MyNotesQuery;
  /** With `projectId` and `includeProjectNotes`: the Project's own Notes only when they are in none of these folders. */
  unfiledOutside?: string[];
  excludeIds?: string[];
  /** Several personal folders at once, by folder: what the person placed there or took out. */
  personalPlacements?: Record<string, Record<string, { removed: boolean; position: number }>>;
  personalPlacement?: { folder: string; entries: Record<string, { removed: boolean; position: number }> };

  q: string | null;
}

interface NoteListFilters extends NoteScopeFilters {
  limit: number;
  offset: number;
}

type NoteTreeRow = { id: string; title: string; status: string; updated_at: string; placements: { collection_id: string; sort_order: number }[] };

interface SpaceObjectRow {
  id: string;
  space_id: string;
  object_type: string;
  title: string;
  status: string;
  visibility: string;
  owner_user_id: string | null;
  primary_project_id: string | null;
  project_folder_id: string | null;
  created_by_user_id: string | null;
}



interface NoteLinkRow {
  from_title?: string | null;
  to_title?: string | null;
  id: string;
  space_id: string;
  from_object_id: string;
  from_object_type: string;
  to_object_id: string;
  to_object_type: string;
  link_type: string;
  status: string;
  confidence: number | string | null;
  metadata_json: unknown;
  created_by_user_id: string | null;
  created_at: unknown;
  updated_at: unknown;
}



const OBJECT_PROFILE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** One route call purges at most this many notes; the next call takes the rest. */
const NOTE_PURGE_BATCH = 500;
const NOTE_PURGE_RETENTION_DAYS = 30;

export class PgKnowledgeRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Counts for the Knowledge overview — every one of them gated. A count is a
   * weaker leak than a list and is still an answer about content the viewer
   * cannot open. Do not filter any of them on `space_id` alone.
   */
  async summary(identity: SpaceUserIdentity): Promise<Record<string, unknown>> {
    const [notes, wiki, sources, claims] = await Promise.all([
      this.db.query<{ status: string; total: string }>(
        `SELECT n.status, count(*)::text AS total
           FROM notes n
           JOIN space_objects so ON so.id = n.object_id AND so.space_id = n.space_id
          WHERE n.space_id = $1 AND so.object_type = 'note'
            AND ${this.readableSpaceObjectClause("so")}
          GROUP BY n.status`,
        [identity.spaceId, identity.userId],
      ),
      this.db.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM ${KNOWLEDGE_ITEM_FROM}
          WHERE ki.space_id = $1 AND ki.status = 'active'
            AND ${this.readableSpaceObjectClause("so")}`,
        [identity.spaceId, identity.userId],
      ),
      this.db.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM ${SOURCE_FROM}
         WHERE s.space_id = $1
           AND ${this.readableSpaceObjectClause("so")}`,
        [identity.spaceId, identity.userId],
      ),
      this.db.query<{ total: string }>(
        `SELECT count(*)::text AS total
           FROM ${CLAIM_FROM}
          WHERE c.space_id = $1
            AND c.status = 'active'
            AND ${this.readableSpaceObjectClause("so")}`,
        [identity.spaceId, identity.userId],
      ),
    ]);
    const noteCounts = { active: 0, archived: 0, deleted: 0, total: 0 };
    for (const row of notes.rows) {
      const total = Number(row.total);
      if (row.status === "active") noteCounts.active = total;
      if (row.status === "archived") noteCounts.archived = total;
      if (row.status === "deleted") noteCounts.deleted = total;
      noteCounts.total += total;
    }
    return {
      notes: noteCounts,
      wiki: { active: countFromRow(wiki.rows[0]) },
      sources: { total: countFromRow(sources.rows[0]) },
      claims: { active: countFromRow(claims.rows[0]) },
    };
  }









  async listItems(identity: SpaceUserIdentity, filters: {
    knowledgeKind: string | null;
    status: string | null;
    visibility: string | null;
    projectId: string | null;
    projectFolderId: string | null;
    q: string | null;
    limit: number;
    offset: number;
  }): Promise<Record<string, unknown>> {
    if (filters.q) return this.inReadSnapshot(repository => repository.readItemPage(identity, filters));
    return this.readItemPage(identity, filters);
  }

  private async readItemPage(identity: SpaceUserIdentity, filters: Parameters<PgKnowledgeRepository["listItems"]>[1]): Promise<Record<string, unknown>> {
    const built = await this.withLineageBodySearch(identity, this.buildItemWhere(identity, { ...filters, q: null }), filters.q,
      KNOWLEDGE_ITEM_FROM, "ki.object_id", ["ki.content"]);
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM ${KNOWLEDGE_ITEM_FROM} ${built.where}`,
      built.params,
    );
    const rows = await this.db.query<WithAccessLevel<KnowledgeItemRow>>(
      `SELECT ${knowledgeItemColumnsWithAccess("$2")}
         FROM ${KNOWLEDGE_ITEM_FROM}
        ${built.where}
        ORDER BY so.updated_at DESC, ki.object_id DESC
        LIMIT $${built.params.length + 1} OFFSET $${built.params.length + 2}`,
      [...built.params, filters.limit, filters.offset],
    );
    return page((await this.withSourceLineage(identity, rows.rows)).map(knowledgeSummaryOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async getItem(identity: SpaceUserIdentity, itemId: string): Promise<Record<string, unknown> | null> {
    const [row] = await this.withSourceLineage(identity, [await this.getVisibleItemRow(identity, itemId)]);
    if (!row) return null;
    return knowledgeItemOut(row, await readableKnowledgeSourceRefs(
      this.db, identity, await this.listKnowledgeSourceRefs(identity, row.id), bodyWithheld(row.effective_access_level),
    ));
  }

  async itemRelations(identity: SpaceUserIdentity, itemId: string): Promise<Record<string, unknown>[]> {
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item) throw new HttpError(404, "Knowledge item not found");
    const rows = await this.db.query<ObjectRelationRow>(
      `SELECT r.id, r.space_id,
              r.from_object_id, from_so.object_type AS from_object_type,
              r.to_object_id, to_so.object_type AS to_object_type,
              r.link_type, r.status, r.confidence, r.evidence_summary,
              r.source_claim_id, r.source_object_id, r.source_proposal_id,
              r.metadata_json, r.created_by_user_id, r.created_by_agent_id,
              r.created_at, r.updated_at
         FROM object_relations r
         JOIN space_objects from_so
           ON from_so.id = r.from_object_id
          AND from_so.space_id = r.space_id
          AND from_so.object_type = 'knowledge_item'
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = r.to_object_id
          AND to_so.space_id = r.space_id
          AND to_so.object_type = 'knowledge_item'
          AND to_so.deleted_at IS NULL
        WHERE r.space_id = $1
          AND (r.from_object_id = $3 OR r.to_object_id = $3)
          AND r.status <> 'archived'
          AND ${this.readableSpaceObjectClause("from_so")}
          AND ${this.readableSpaceObjectClause("to_so")}
        ORDER BY r.updated_at DESC, r.id DESC`,
      [identity.spaceId, identity.userId, itemId],
    );
    return (await readableRelationRows(this.db, identity, rows.rows)).map(objectRelationAsKnowledgeRelationOut);
  }

  async entityLinks(identity: SpaceUserIdentity, filters: Record<string, string | undefined>): Promise<Record<string, unknown>[]> {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = [
      "r.space_id = $1",
      this.readableSpaceObjectClause("from_so"),
      this.readableSpaceObjectClause("to_so"),
    ];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const sourceType = optionalString(filters.source_type);
    const sourceId = optionalString(filters.source_id);
    const targetType = optionalString(filters.target_type);
    const targetId = optionalString(filters.target_id);
    const status = optionalString(filters.status);
    if (sourceType) clauses.push(`from_so.object_type = ${add(sourceType)}`);
    if (sourceId) clauses.push(`r.from_object_id = ${add(sourceId)}`);
    if (targetType) clauses.push(`to_so.object_type = ${add(targetType)}`);
    if (targetId) clauses.push(`r.to_object_id = ${add(targetId)}`);
    if (status) clauses.push(`r.status = ${add(status)}`);
    const rows = await this.db.query<ObjectRelationRow>(
      `SELECT r.id, r.space_id,
              r.from_object_id, from_so.object_type AS from_object_type,
              r.to_object_id, to_so.object_type AS to_object_type,
              r.link_type, r.status, r.confidence, r.evidence_summary,
              r.source_claim_id, r.source_object_id, r.source_proposal_id,
              r.metadata_json, r.created_by_user_id, r.created_by_agent_id,
              r.created_at, r.updated_at
         FROM object_relations r
         JOIN space_objects from_so
           ON from_so.id = r.from_object_id
          AND from_so.space_id = r.space_id
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = r.to_object_id
          AND to_so.space_id = r.space_id
          AND to_so.deleted_at IS NULL
        WHERE ${clauses.join(" AND ")}
        ORDER BY r.created_at DESC, r.id DESC`,
      params,
    );
    return (await readableRelationRows(this.db, identity, rows.rows)).map(objectRelationAsEntityLinkOut);
  }

  async listClaims(identity: SpaceUserIdentity, filters: {
    claimKind: string | null;
    status: string | null;
    subjectObjectId: string | null;
    q: string | null;
    limit: number;
    offset: number;
  }): Promise<Record<string, unknown>> {
    if (filters.q) return this.inReadSnapshot(repository => repository.readClaimPage(identity, filters));
    return this.readClaimPage(identity, filters);
  }

  private async readClaimPage(identity: SpaceUserIdentity, filters: Parameters<PgKnowledgeRepository["listClaims"]>[1]): Promise<Record<string, unknown>> {
    const built = await this.withLineageBodySearch(identity, this.buildClaimWhere(identity, { ...filters, q: null }), filters.q,
      CLAIM_FROM, "c.object_id", ["c.claim_text", "c.subject_text"]);
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM ${CLAIM_FROM} ${built.where}`,
      built.params,
    );
    const rows = await this.db.query<WithAccessLevel<ClaimRow>>(
      `SELECT ${claimColumnsWithAccess("$2")}
         FROM ${CLAIM_FROM}
        ${built.where}
        ORDER BY so.updated_at DESC, c.object_id DESC
        LIMIT $${built.params.length + 1} OFFSET $${built.params.length + 2}`,
      [...built.params, filters.limit, filters.offset],
    );
    return page((await this.withSourceLineage(identity, rows.rows)).map(claimSummaryOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async getClaim(identity: SpaceUserIdentity, claimId: string): Promise<Record<string, unknown> | null> {
    const visible = await this.getVisibleClaimRow(identity, claimId);
    const [row] = await this.withSourceLineage(identity, [visible]);
    if (!visible || !row) return null;
    // An evidence row's quote is its own Source's text: it follows the claim's own level and its
    // Sources (`readableClaimSourceRows`), not the lineage of the claim's other evidence.
    return claimOut(row, await this.listClaimSourceRows(identity, claimId, bodyWithheld(visible.effective_access_level)));
  }

  async claimSources(identity: SpaceUserIdentity, claimId: string): Promise<Record<string, unknown>[]> {
    const claim = await this.getVisibleClaimRow(identity, claimId);
    if (!claim) throw new HttpError(404, "Claim not found");
    return this.listClaimSourceRows(identity, claimId, bodyWithheld(claim.effective_access_level));
  }

  async claimRelations(identity: SpaceUserIdentity, claimId: string): Promise<Record<string, unknown>[]> {
    const claim = await this.getVisibleClaimRow(identity, claimId);
    if (!claim) throw new HttpError(404, "Claim not found");
    const rows = await this.db.query<ObjectRelationRow>(
      `SELECT r.id, r.space_id,
              r.from_object_id, from_so.object_type AS from_object_type,
              r.to_object_id, to_so.object_type AS to_object_type,
              r.link_type, r.status, r.confidence, r.evidence_summary,
              r.source_claim_id, r.source_object_id, r.source_proposal_id,
              r.metadata_json, r.created_by_user_id, r.created_by_agent_id,
              r.created_at, r.updated_at
         FROM object_relations r
         JOIN space_objects from_so
           ON from_so.id = r.from_object_id
          AND from_so.space_id = r.space_id
          AND from_so.object_type = 'claim'
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = r.to_object_id
          AND to_so.space_id = r.space_id
          AND to_so.object_type = 'claim'
          AND to_so.deleted_at IS NULL
        WHERE r.space_id = $1
          AND (r.from_object_id = $3 OR r.to_object_id = $3)
          AND r.status <> 'archived'
          AND ${this.readableSpaceObjectClause("from_so")}
          AND ${this.readableSpaceObjectClause("to_so")}
        ORDER BY r.updated_at DESC, r.id DESC`,
      [identity.spaceId, identity.userId, claimId],
    );
    return (await readableRelationRows(this.db, identity, rows.rows)).map(objectRelationAsClaimRelationOut);
  }

  async objectRelations(identity: SpaceUserIdentity, filters: Record<string, string | undefined>): Promise<Record<string, unknown>[]> {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = [
      "r.space_id = $1",
      this.readableSpaceObjectClause("from_so"),
      this.readableSpaceObjectClause("to_so"),
      `(r.source_claim_id IS NULL OR (
        source_claim_so.id IS NOT NULL
        AND ${this.readableSpaceObjectClause("source_claim_so")}
      ))`,
      `(r.source_object_id IS NULL OR (
        source_so.id IS NOT NULL
        AND ${this.readableSpaceObjectClause("source_so")}
      ))`,
    ];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    for (const key of ["from_object_id", "to_object_id", "link_type", "status", "source_claim_id", "source_object_id"]) {
      const value = optionalString(filters[key]);
      if (value) clauses.push(`r.${key} = ${add(value)}`);
    }
    const rows = await this.db.query<ObjectRelationRow>(
      `SELECT r.id, r.space_id,
              r.from_object_id, from_so.object_type AS from_object_type,
              r.to_object_id, to_so.object_type AS to_object_type,
              r.link_type, r.status, r.confidence, r.evidence_summary,
              r.source_claim_id, r.source_object_id, r.source_proposal_id,
              r.metadata_json, r.created_by_user_id, r.created_by_agent_id,
              r.created_at, r.updated_at
         FROM object_relations r
         JOIN space_objects from_so
           ON from_so.id = r.from_object_id
          AND from_so.space_id = r.space_id
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = r.to_object_id
          AND to_so.space_id = r.space_id
          AND to_so.deleted_at IS NULL
         LEFT JOIN claims source_claim
           ON source_claim.object_id = r.source_claim_id
          AND source_claim.space_id = r.space_id
         LEFT JOIN space_objects source_claim_so
           ON source_claim_so.id = source_claim.object_id
          AND source_claim_so.space_id = source_claim.space_id
          AND source_claim_so.object_type = 'claim'
          AND source_claim_so.deleted_at IS NULL
         LEFT JOIN space_objects source_so
           ON source_so.id = r.source_object_id
          AND source_so.space_id = r.space_id
          AND source_so.deleted_at IS NULL
        WHERE ${clauses.join(" AND ")}
        ORDER BY r.updated_at DESC, r.id DESC`,
      params,
    );
    return (await readableRelationRows(this.db, identity, rows.rows)).map(objectRelationOut);
  }

  async proposeClaimCreate(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<ProposalOut> {
    const claimText = requiredString(body.claim_text, "claim_text");
    const claimKind = requiredString(body.claim_kind ?? "fact", "claim_kind");
    if (!CLAIM_KINDS.has(claimKind)) throw new HttpError(422, "invalid claim_kind");
    const objectProfileValidation = await this.validateObjectProfileProposalFields(identity, "claim", claimKind, body, {
      validateWhenFieldsAbsent: true,
    });
    const status = requiredString(body.status ?? "active", "status");
    if (!CLAIM_STATUSES.has(status)) throw new HttpError(422, "invalid claim status");
    const createStatusError = claimCreateStatusError(status);
    if (createStatusError) throw new HttpError(422, createStatusError);
    const visibility = requiredString(body.visibility ?? "space_shared", "visibility");
    if (!KNOWLEDGE_VISIBILITIES.has(visibility)) throw new HttpError(422, "invalid visibility");
    const confidenceMethod = requiredString(body.confidence_method ?? "human_confirmed", "confidence_method");
    if (!CLAIM_CONFIDENCE_METHODS.has(confidenceMethod)) throw new HttpError(422, "invalid confidence_method");
    const resolutionState = requiredString(body.resolution_state ?? "unreviewed", "resolution_state");
    if (!CLAIM_RESOLUTION_STATES.has(resolutionState)) throw new HttpError(422, "invalid resolution_state");
    const resolutionStateError = claimResolutionStateError(status, resolutionState);
    if (resolutionStateError) throw new HttpError(422, resolutionStateError);
    const subjectObjectId = optionalString(body.subject_object_id);
    const subjectText = optionalString(body.subject_text);
    if (!subjectObjectId && !subjectText) throw new HttpError(422, "subject_object_id or subject_text is required");
    if (subjectObjectId) await this.requireVisibleSpaceObject(identity, subjectObjectId, "Claim subject not found");
    const holderObjectId = optionalString(body.holder_object_id);
    if (holderObjectId) await this.requireVisibleSpaceObject(identity, holderObjectId, "Claim holder not found");
    const holderType = optionalString(body.holder_type);
    const holderId = optionalString(body.holder_id);
    if ((holderType && !holderId) || (!holderType && holderId)) throw new HttpError(422, "holder_type and holder_id must be provided together");
    if (holderObjectId && (holderType || holderId)) throw new HttpError(422, "holder_object_id cannot be combined with holder_type/holder_id");
    const sources = await this.normalizeClaimSources(identity, Array.isArray(body.sources) ? body.sources : body.claim_sources);
    const title = optionalString(body.title) ?? titleFromClaimText(claimText);
    const metadata = optionalObject(body.metadata) ?? {};
    const payload = {
      ...body,
      operation: "claim_create",
      claim_kind: claimKind,
      claim_text: claimText,
      title,
      subject_object_id: subjectObjectId,
      subject_text: subjectText,
      holder_object_id: holderObjectId,
      holder_type: holderType,
      holder_id: holderId,
      status,
      visibility,
      confidence: confidence(body.confidence),
      confidence_method: confidenceMethod,
      resolution_state: resolutionState,
      normalized_claim_hash: optionalString(body.normalized_claim_hash) ?? hashClaimText(claimText),
      sources,
      metadata: withObjectProfileFieldMetadata(metadata, objectProfileValidation.fields),
      ...objectProfileValidationPayload(objectProfileValidation),
    };
    return this.insertKnowledgeProposal(identity, {
      proposalType: "claim_create",
      title: `Claim: ${title}`,
      payload,
      rationale: optionalString(body.rationale) ?? "Claim creation requested.",
      projectFolderId: optionalString(body.project_folder_id),
      projectId: optionalString(body.project_id),
      visibility: visibility as "private" | "space_shared" | "selected_users",
    });
  }

  async proposeClaimUpdate(identity: SpaceUserIdentity, claimId: string, body: Record<string, unknown>): Promise<ProposalOut> {
    assertNoContentAccessUpdate(body);
    const claim = await this.getVisibleClaimRow(identity, claimId);
    if (!claim || !canMutateClaim(claim, identity.userId)) throw new HttpError(404, "Claim not found");
    const claimKind = optionalString(body.claim_kind);
    if (claimKind && !CLAIM_KINDS.has(claimKind)) throw new HttpError(422, "invalid claim_kind");
    const nextClaimKindForValidation = claimKind ?? claim.claim_kind;
    const objectProfileValidation = await this.validateObjectProfileProposalFields(identity, "claim", nextClaimKindForValidation, body, {
      validateWhenFieldsAbsent: Boolean(claimKind),
    });
    const status = optionalString(body.status);
    if (status && !CLAIM_STATUSES.has(status)) throw new HttpError(422, "invalid claim status");
    const nextStatus = status ?? claim.status;
    const transitionError = claimStatusTransitionError(claim.status, nextStatus);
    if (transitionError) throw new HttpError(422, transitionError);
    const confidenceMethod = optionalString(body.confidence_method);
    if (confidenceMethod && !CLAIM_CONFIDENCE_METHODS.has(confidenceMethod)) throw new HttpError(422, "invalid confidence_method");
    const resolutionState = optionalString(body.resolution_state);
    if (resolutionState && !CLAIM_RESOLUTION_STATES.has(resolutionState)) throw new HttpError(422, "invalid resolution_state");
    const nextResolutionState = resolutionState ?? claim.resolution_state;
    const resolutionStateError = claimResolutionStateError(nextStatus, nextResolutionState);
    if (resolutionStateError) throw new HttpError(422, resolutionStateError);
    const subjectObjectId = optionalString(body.subject_object_id);
    if (subjectObjectId) await this.requireVisibleSpaceObject(identity, subjectObjectId, "Claim subject not found");
    const holderObjectId = optionalString(body.holder_object_id);
    if (holderObjectId) await this.requireVisibleSpaceObject(identity, holderObjectId, "Claim holder not found");
    const sources = Object.hasOwn(body, "sources") || Object.hasOwn(body, "claim_sources")
      ? await this.normalizeClaimSources(identity, Array.isArray(body.sources) ? body.sources : body.claim_sources)
      : undefined;
    const nextText = optionalString(body.claim_text) ?? claim.claim_text;
    const supersededByClaimId = optionalString(body.superseded_by_claim_id);
    let metadata = Object.hasOwn(body, "metadata") ? (optionalObject(body.metadata) ?? {}) : undefined;
    if (objectProfileValidation.fields) {
      metadata = withObjectProfileFieldMetadata(metadata ?? optionalObject(claim.metadata_json) ?? {}, objectProfileValidation.fields);
    }
    if (supersededByClaimId) {
      if (supersededByClaimId === claimId) throw new HttpError(422, "superseded_by_claim_id must differ from target claim");
      const successor = await this.getVisibleClaimRow(identity, supersededByClaimId);
      if (!successor || !canMutateClaim(successor, identity.userId)) {
        throw new HttpError(404, "Superseding Claim not found");
      }
      metadata = { ...(metadata ?? optionalObject(claim.metadata_json) ?? {}), superseded_by_claim_id: supersededByClaimId };
    }
    if (nextStatus === "superseded" && !supersededByClaimId && !(await this.hasActiveSupersedingClaimRelation(identity.spaceId, claimId))) {
      throw new HttpError(422, "superseded Claims require superseded_by_claim_id or an active supersedes relation");
    }
    const payload = {
      ...body,
      operation: "claim_update",
      target_claim_id: claimId,
      claim_kind: claimKind,
      claim_text: optionalString(body.claim_text),
      title: optionalString(body.title),
      status,
      confidence: Object.hasOwn(body, "confidence") ? confidence(body.confidence) : undefined,
      confidence_method: confidenceMethod,
      resolution_state: resolutionState,
      normalized_claim_hash: optionalString(body.normalized_claim_hash) ?? (Object.hasOwn(body, "claim_text") ? hashClaimText(nextText) : undefined),
      sources,
      superseded_by_claim_id: supersededByClaimId,
      metadata,
      ...objectProfileValidationPayload(objectProfileValidation),
    };
    return this.insertKnowledgeProposal(identity, {
      proposalType: "claim_update",
      title: `Update claim: ${claim.title}`,
      payload,
      rationale: optionalString(body.rationale) ?? "Claim update requested.",
      projectFolderId: claim.project_folder_id,
      projectId: claim.primary_project_id,
      visibility: normalizedKnowledgeVisibility(claim.visibility),
    });
  }

  async proposeClaimArchive(identity: SpaceUserIdentity, claimId: string): Promise<ProposalOut> {
    const claim = await this.getVisibleClaimRow(identity, claimId);
    if (!claim || !canMutateClaim(claim, identity.userId)) throw new HttpError(404, "Claim not found");
    const transitionError = claimStatusTransitionError(claim.status, "archived");
    if (transitionError) throw new HttpError(422, transitionError);
    return this.insertKnowledgeProposal(identity, {
      proposalType: "claim_archive",
      title: `Archive claim: ${claim.title}`,
      payload: {
        operation: "claim_archive",
        target_claim_id: claimId,
        proposed_content: claim.claim_text,
      },
      rationale: "Claim archive requested.",
      projectFolderId: claim.project_folder_id,
      projectId: claim.primary_project_id,
      visibility: normalizedKnowledgeVisibility(claim.visibility),
    });
  }


  async proposeObjectRelationArchive(
    identity: SpaceUserIdentity,
    relationId: string,
    metadataPatch: Record<string, unknown> = {},
  ): Promise<ProposalOut> {
    const relation = await this.getObjectRelationRow(identity, relationId);
    if (!relation) throw new HttpError(404, "Object relation not found");
    const fromObject = await this.requireVisibleSpaceObject(identity, relation.from_object_id, "Object relation not found");
    await this.requireVisibleSpaceObject(identity, relation.to_object_id, "Object relation not found");
    if (relation.link_type === "affiliated_with" && Object.hasOwn(metadataPatch, "end_date")) {
      const start = AffiliationDateSchema.nullish().safeParse(optionalObject(relation.metadata_json)?.start_date);
      if (!start.success) {
        throw new AffiliationArchiveDateError("Stored affiliation start date is invalid");
      }
      const end = AffiliationDateSchema.nullable().safeParse(metadataPatch.end_date);
      if (!end.success) throw new AffiliationArchiveDateError("Invalid affiliation end date");
      if (!affiliationDatesInOrder(start.data, end.data)) {
        throw new AffiliationArchiveDateError("End date must not precede start date");
      }
    }
    return this.insertKnowledgeProposal(identity, {
      proposalType: "object_relation_delete",
      title: "Archive object relation",
      payload: {
        operation: "object_relation_delete",
        relation_id: relationId,
        metadata_patch: metadataPatch,
      },
      rationale: "Object relation archive requested.",
      projectFolderId: fromObject.project_folder_id,
      projectId: fromObject.primary_project_id,
      visibility: normalizedKnowledgeVisibility(fromObject.visibility),
    });
  }

  async proposeCreate(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<ProposalOut> {
    const knowledgeKind = requiredString(body.knowledge_kind ?? "concept", "knowledge_kind");
    if (!KNOWLEDGE_KINDS.has(knowledgeKind)) throw new HttpError(422, "invalid knowledge_kind");
    const objectProfileValidation = await this.validateObjectProfileProposalFields(identity, "knowledge_item", knowledgeKind, body, {
      validateWhenFieldsAbsent: true,
    });
    const contentFormat = requiredString(body.content_format ?? "markdown", "content_format");
    if (!CONTENT_FORMATS.has(contentFormat)) throw new HttpError(422, "invalid content_format");
    const visibility = requiredString(body.visibility ?? "space_shared", "visibility");
    if (!KNOWLEDGE_VISIBILITIES.has(visibility)) throw new HttpError(422, "invalid visibility");
    const payload = {
      ...body,
      operation: "create",
      knowledge_kind: knowledgeKind,
      title: requiredString(body.title, "title"),
      content: requiredString(body.content, "content"),
      content_format: contentFormat,
      visibility,
      tags: stringArray(body.tags),
      source_refs: Array.isArray(body.source_refs) ? body.source_refs : [],
      ...objectProfileValidationPayload(objectProfileValidation),
    };
    return this.insertKnowledgeProposal(identity, {
      proposalType: "knowledge_create",
      title: payload.title,
      payload,
      rationale: optionalString(body.rationale) ?? "Knowledge creation requested.",
      projectFolderId: optionalString(body.project_folder_id),
      projectId: optionalString(body.project_id),
      visibility: visibility as "private" | "space_shared" | "selected_users",
    });
  }

  /**
   * Promote a passage of a Note into a Knowledge Item.
   *
   * This builds an ordinary `knowledge_create` proposal and nothing bypasses
   * the review gate. The proposal carries "this knowledge came from my note"
   * as a `source_refs` entry of type `note`.
   *
   * The carrier is `provenance_links`. Widening `knowledge_item_sources.source_id`'s foreign key from
   * `sources(object_id)` to `space_objects(id)` would enlarge what B12A calls
   * a *curated citation and evidence* path so it could carry an unreviewed
   * one; a dedicated column or table would be a third provenance mechanism.
   * `provenance_links` already answers this exact question — a knowledge
   * item's `source_refs` are read from it with `target_type = 'knowledge'` —
   * so `note` joins that one vocabulary. Do not copy the list into a second
   * place.
   *
   * The Note keeps its content. Promotion is not a move.
   */
  async promoteNoteToKnowledge(identity: SpaceUserIdentity, noteId: string, body: Record<string, unknown>): Promise<ProposalOut> {
    const note = await this.getNoteRow(identity, noteId);
    if (!note) throw new HttpError(404, "Note not found");
    const content = requiredString(body.content, "content");
    // The passage the user selected, not the note's whole text. A note usually
    // holds several ideas. Do not promote all of them as one item.
    const title = optionalString(body.title) ?? note.title;
    const projectId = optionalString(body.project_id) ?? note.primary_project_id;
    return this.proposeCreate(identity, {
      ...body,
      title,
      content,
      source_refs: [
        ...(Array.isArray(body.source_refs) ? body.source_refs : []),
        {
          source_type: "note",
          source_id: noteId,
          source_trust: "user_confirmed",
          evidence_json: { note_version: note.version, excerpt: content.slice(0, 2000) },
        },
      ],
      // A promoted passage stays in the Project the note belongs to unless the
      // caller says otherwise, so the item lands where the work happened.
      ...(projectId ? { project_id: projectId } : {}),
    });
  }

  /**
   * The knowledge items a note produced.
   *
   * An item lists its `source_refs`, so it can say it came from a note. The
   * note lists the items: a user who promoted three passages sees the three
   * items without knowing their ids. Read from `provenance_links` rather than
   * `note_links`, because promotion records provenance, not navigation — and
   * an item created from a note may never be linked to it. Each item's
   * preview is its body, so it is withheld unless the reader reads the item's
   * whole Source lineage (`withSourceLineage`), which may name more than this
   * Note.
   */
  async knowledgeItemsPromotedFromNote(identity: SpaceUserIdentity, noteId: string): Promise<Record<string, unknown>[]> {
    if (!(await this.getNoteHead(identity, noteId))) throw new HttpError(404, "Note not found");
    const rows = await this.db.query<WithAccessLevel<KnowledgeItemRow>>(
      `SELECT ${knowledgeItemColumnsWithAccess("$2")}
         FROM ${KNOWLEDGE_ITEM_FROM}
        WHERE ki.space_id = $1
          -- An item promoted more than once from the Note (several provenance rows) is listed once.
          AND EXISTS (SELECT 1 FROM provenance_links pl
                       WHERE pl.space_id = ki.space_id AND pl.target_type = 'knowledge' AND pl.target_id = ki.object_id
                         AND pl.source_type = 'note' AND pl.source_id = $3)
          AND so.deleted_at IS NULL
          AND ${contentReadSql("space_object", "so", "$2")}
        ORDER BY so.created_at DESC, ki.object_id DESC`,
      [identity.spaceId, identity.userId, noteId],
    );
    return (await this.withSourceLineage(identity, rows.rows)).map(knowledgeSummaryOut);
  }

  async proposeUpdate(identity: SpaceUserIdentity, itemId: string, body: Record<string, unknown>): Promise<ProposalOut> {
    assertNoContentAccessUpdate(body);
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item) throw new HttpError(404, "Knowledge item not found");
    if (!canMutateKnowledge(item, identity.userId)) throw new HttpError(404, "Knowledge item not found");
    const objectProfileValidation = await this.validateObjectProfileProposalFields(identity, "knowledge_item", item.knowledge_kind, body, {
      validateWhenFieldsAbsent: false,
    });
    const contentFormat = requiredString(body.content_format ?? item.content_format, "content_format");
    if (!CONTENT_FORMATS.has(contentFormat)) throw new HttpError(422, "invalid content_format");
    const payload = {
      ...body,
      operation: "update",
      target_item_id: itemId,
      title: requiredString(body.title, "title"),
      content: requiredString(body.content, "content"),
      content_format: contentFormat,
      tags: stringArray(body.tags),
      source_refs: Array.isArray(body.source_refs) ? body.source_refs : [],
      ...objectProfileValidationPayload(objectProfileValidation),
    };
    return this.insertKnowledgeProposal(identity, {
      proposalType: "knowledge_update",
      title: `Update: ${payload.title}`,
      payload,
      rationale: optionalString(body.rationale) ?? "Knowledge update requested.",
      projectFolderId: item.project_folder_id,
      projectId: item.project_id,
      visibility: normalizedKnowledgeVisibility(item.visibility),
    });
  }

  async proposeArchive(identity: SpaceUserIdentity, itemId: string): Promise<ProposalOut> {
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item || !canMutateKnowledge(item, identity.userId)) {
      throw new HttpError(404, "Knowledge item not found");
    }
    return this.insertKnowledgeProposal(identity, {
      proposalType: "knowledge_archive",
      title: `Archive: ${item.title}`,
      payload: {
        operation: "archive",
        target_item_id: itemId,
        proposed_content: item.content,
      },
      rationale: "Knowledge archive requested.",
      projectFolderId: item.project_folder_id,
      projectId: item.project_id,
      visibility: normalizedKnowledgeVisibility(item.visibility),
    });
  }

  async listSources(identity: SpaceUserIdentity, filters: {
    sourceType: string | null;
    status: string | null;
    q: string | null;
    limit: number;
    offset: number;
  }): Promise<Record<string, unknown>> {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = ["s.space_id = $1", contentReadSql("space_object", "so", "$2")];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filters.sourceType) clauses.push(`s.source_type = ${add(filters.sourceType)}`);
    if (filters.status) clauses.push(`s.status = ${add(filters.status)}`);
    if (filters.q) {
      const queryParam = add(`%${escapeLikePattern(filters.q)}%`);
      clauses.push(`(so.title ILIKE ${queryParam} ESCAPE '\\' OR s.uri ILIKE ${queryParam} ESCAPE '\\')`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM ${SOURCE_FROM} ${where}`,
      params,
    );
    const rows = await this.db.query<SourceRow>(
      `SELECT ${SOURCE_COLUMNS}
         FROM ${SOURCE_FROM}
        ${where}
        ORDER BY so.updated_at DESC, s.object_id DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    return page(rows.rows.map(sourceSummaryOut), countFromRow(total.rows[0]), filters.limit, filters.offset);
  }

  async getSource(identity: SpaceUserIdentity, sourceId: string, options: { logRead?: boolean } = {}): Promise<Record<string, unknown> | null> {
    const row = await this.readSourceRecord(identity, sourceId);
    // A record whose connection the reader may not read was not read in detail.
    if (row && !row.lineage_withheld && (options.logRead ?? true)) {
      try { await recordDetailRead(this.db,{spaceId:identity.spaceId,viewerUserId:identity.userId,resourceType:"space_object",resourceId:sourceId}); }
      catch (error) { throw contentAuditFailure(error); }
    }
    return row ? sourceRecordOut(row) : null;
  }

  /**
   * A Source record and the lineage judged on it, from one snapshot: an update
   * replaces the body and the metadata naming its connections together, so a
   * body is never released by another version's connections.
   */
  private async readSourceRecord(identity: SpaceUserIdentity, sourceId: string) {
    return this.inReadSnapshot(async repository => repository.withSourceRecordLineage(identity, await repository.getSourceRow(identity, sourceId)));
  }

  async createSource(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const now = new Date().toISOString();
    const sourceType = requiredString(body.source_type, "source_type");
    if (!SOURCE_TYPES.has(sourceType)) throw new HttpError(422, "invalid source_type");
    const status = optionalString(body.status) ?? "raw";
    if (!SOURCE_STATUSES.has(status)) throw new HttpError(422, "invalid source status");
    const objectId = randomUUID();
    const object = buildSpaceObjectInsert({
      id: objectId,
      spaceId: identity.spaceId,
      objectType: "source",
      title: requiredString(body.title, "title"),
      summary: optionalString(body.summary),
      visibility: requiredString(body.visibility, "visibility"),
      primaryProjectId: optionalString(body.project_id),
      projectFolderId: optionalString(body.project_folder_id),
      ownerUserId: identity.userId,
      createdByUserId: identity.userId,
      createdAt: now,
    });
    const n = object.params.length;
    await this.db.query(
      `WITH obj AS (
         ${object.sql}
       ), src AS (
         INSERT INTO sources (
           object_id, space_id, status, source_type, uri, content_ref, raw_text, summary,
           metadata_json, source_activity_id
         ) VALUES (
           $${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, $${n + 6}, $${n + 7}, $${n + 8},
           $${n + 9}::jsonb, $${n + 10}
         )
       )
       SELECT 1`,
      [
        ...object.params,
        objectId,
        identity.spaceId,
        status,
        sourceType,
        optionalString(body.uri),
        optionalString(body.content_ref),
        optionalString(body.raw_text),
        optionalString(body.summary),
        JSON.stringify(optionalObject(body.metadata) ?? {}),
        optionalString(body.source_activity_id),
      ],
    );
    await this.safeReindex(identity, ["source", objectId]);
    // The INSERTs above are data-modifying CTEs, and a statement's own SELECT
    // cannot see what its CTEs wrote — so the row is read back afterwards,
    // through the gate, which also gives it the creator's access level.
    const created = await this.readSourceRecord(identity, objectId);
    if (!created) throw new HttpError(404, "Source not found");
    return sourceRecordOut(created);
  }

  async updateSource(identity: SpaceUserIdentity, sourceId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const existing = await this.getSourceRow(identity, sourceId);
    if (!existing) throw new HttpError(404, "Source not found");
    await assertWritableSpaceObject(this.db, identity, sourceId, "Source not found");
    const now = new Date().toISOString();
    const status = optionalString(body.status);
    if (status && !SOURCE_STATUSES.has(status)) throw new HttpError(422, "invalid source status");
    const result = await this.db.query<SourceRow>(
      `WITH obj AS (
         UPDATE space_objects
            SET title = COALESCE($3, title),
                summary = CASE WHEN $10::boolean THEN $11 ELSE summary END,
                updated_at = $15
          WHERE id = $1 AND space_id = $2 AND object_type = 'source'
          RETURNING id
       ), src AS (
         UPDATE sources
            SET status = COALESCE($14, status),
                uri = CASE WHEN $4::boolean THEN $5 ELSE uri END,
                content_ref = CASE WHEN $6::boolean THEN $7 ELSE content_ref END,
                raw_text = CASE WHEN $8::boolean THEN $9 ELSE raw_text END,
                summary = CASE WHEN $10::boolean THEN $11 ELSE summary END,
                metadata_json = CASE WHEN $12::boolean THEN $13::jsonb ELSE metadata_json END
          WHERE object_id = $1 AND space_id = $2 AND EXISTS (SELECT 1 FROM obj)
          RETURNING object_id
       )
       SELECT ${SOURCE_COLUMNS}
         FROM ${SOURCE_FROM}
        WHERE s.object_id = $1 AND s.space_id = $2`,
      [
        sourceId,
        identity.spaceId,
        optionalString(body.title),
        Object.hasOwn(body, "uri"),
        optionalString(body.uri),
        Object.hasOwn(body, "content_ref"),
        optionalString(body.content_ref),
        Object.hasOwn(body, "raw_text"),
        optionalString(body.raw_text),
        Object.hasOwn(body, "summary"),
        optionalString(body.summary),
        Object.hasOwn(body, "metadata"),
        JSON.stringify(optionalObject(body.metadata) ?? {}),
        status,
        now,
      ],
    );
    const row = result.rows[0]!;
    await this.safeReindex(identity, ["source", row.id]);
    // Re-read through the gate so the response carries this viewer's level:
    // being able to update a source is not the same as reading its body.
    const updated = await this.readSourceRecord(identity, row.id);
    if (!updated) throw new HttpError(404, "Source not found");
    return sourceRecordOut(updated);
  }

  async archiveSource(identity: SpaceUserIdentity, sourceId: string): Promise<Record<string, unknown>> {
    const row = await this.updateSource(identity, sourceId, { status: "archived" });
    return row;
  }

  async listItemSources(identity: SpaceUserIdentity, itemId: string, options: { logRead?: boolean } = {}): Promise<Record<string, unknown>[]> {
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item) throw new HttpError(404, "Knowledge item not found");
    return this.listKnowledgeItemSourceLinks("knowledge_item_id", itemId, identity, options.logRead ?? true);
  }

  async listSourceItems(identity: SpaceUserIdentity, sourceId: string, options: { logRead?: boolean } = {}): Promise<Record<string, unknown>[]> {
    const source = await this.getSourceRow(identity, sourceId);
    if (!source) throw new HttpError(404, "Source not found");
    return this.listKnowledgeItemSourceLinks("source_id", sourceId, identity, options.logRead ?? true);
  }

  async createItemSource(identity: SpaceUserIdentity, itemId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item || !canMutateKnowledge(item, identity.userId)) throw new HttpError(404, "Knowledge item not found");
    const sourceId = requiredString(body.source_id, "source_id");
    if (!(await this.getSourceRow(identity, sourceId))) throw new HttpError(404, "Source not found");
    const now = new Date().toISOString();
    const result = await this.db.query<Record<string, unknown>>(
      `INSERT INTO knowledge_item_sources (
         id, space_id, knowledge_item_id, source_id, relation_type, locator,
         quote, note, confidence, created_by_user_id, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11
       )
       RETURNING id, space_id, knowledge_item_id, source_id, relation_type,
                 locator, quote, note, confidence, created_by_user_id, created_at`,
      [
        randomUUID(),
        identity.spaceId,
        itemId,
        sourceId,
        // The column, the list read model, and this route's RETURNING all call
        // it relation_type; `link_type` stays accepted for older callers.
        optionalString(body.relation_type) ?? optionalString(body.link_type) ?? "derived_from",
        optionalString(body.locator),
        optionalString(body.quote),
        optionalString(body.note),
        confidence(body.confidence),
        identity.userId,
        now,
      ],
    );
    const row = normalizeDates(result.rows[0]!);
    await this.safeReindex(identity, ["knowledge_item", itemId], ["source", sourceId]);
    return row;
  }

  async deleteItemSource(identity: SpaceUserIdentity, itemId: string, linkId: string): Promise<void> {
    const item = await this.getVisibleItemRow(identity, itemId);
    if (!item || !canMutateKnowledge(item, identity.userId)) throw new HttpError(404, "Knowledge item not found");
    await this.db.query(
      `DELETE FROM knowledge_item_sources
        WHERE id = $1 AND knowledge_item_id = $2 AND space_id = $3`,
      [linkId, itemId, identity.spaceId],
    );
    await this.safeReindex(identity, ["knowledge_item", itemId]);
  }

  /** One account snapshot, with the current read gates of each source. */
  async personalGraph(userId: string, query: typeof MyNoteGraphQuery._output, frontend?: string) {
    return this.inReadSnapshot(async repo => {
      const { depth, root, citations, ...filters } = query;
      if (citations && root) {
        const lookup = async (starred: string[]) =>
          (await repo.readMyNotes(userId, { starred, lookup: "all_states" }, true)).items.filter(row => row.status !== "deleted");
        const [host] = await lookup([root]);
        if (!host) throw new HttpError(404, "Note unavailable");
        const spaces = await noteOrganizerSpaces(repo.db, userId);
        const { incoming, ids } = await citationCandidates(repo.db, host, spaces.map(row => row.id), frontend);
        return myNoteGraph(repo.db, [host, ...await lookup(ids.filter(id => id !== root))], root, depth, frontend, incoming);
      }
      // The graph of a Project is of all its Notes.
      const scope: MyNotesQuery = { ...filters, ...(filters.project && !filters.folder && { subfolders: "true" as const }) };
      const { items } = await repo.readMyNotes(userId, scope, true, true);
      if (root) items.push(...(await repo.readMyNotes(userId, { ...scope, status: "archived" }, true, true)).items);
      return myNoteGraph(repo.db, items, root, depth, frontend);
    });
  }

  async personalPreview(userId: string, pointer: typeof MyNotePreviewQuery._output, validator?: string) {
    return withQueryableTransaction(this.db, async db => {
      if (independentPoolOrNull(this.db)) await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      const { host, hostSpace, spaceId, noteId, version, sourceBlockId } = pointer;
      const repo = new PgKnowledgeRepository(db);
      const spaces = await noteOrganizerSpaces(db, userId);
      const source = spaces.find(row => row.id === spaceId);
      const denied = () => new HttpError(404, "Reference unavailable");
      if (!source || !spaces.some(row => row.id === hostSpace)) throw denied();
      const parent = await repo.getNoteRow({ userId, spaceId: hostSpace }, host, true);
      if (parent?.effective_access_level !== "full") throw denied();
      const target = host === noteId && spaceId === hostSpace ? parent : await repo.getNoteRow({ userId, spaceId }, noteId, true);
      if (target?.effective_access_level !== "full" || target.status !== "active" || target.deleted_at || target.archived_at) throw denied();
      const doc = version === null ? target.content_json : (await db.query<{ content_json: unknown }>(
        "SELECT content_json FROM note_revisions WHERE space_id=$1 AND note_id=$2 AND version=$3",
        [spaceId, noteId, version])).rows[0]?.content_json;
      if (!doc) throw denied();
      const block = sourceBlockId && referencedBlock(doc, sourceBlockId);
      if (sourceBlockId && (!block || block.type === "noteQuery")) throw denied();
      // Never return an executable document, query or nested reference.
      const text = block ? pmBlockText(stripNoteAtomPayloads(block)) : normalizePmText(stripNoteAtomPayloads(doc as Record<string, unknown>));
      const body = { title: target.title, space: source.name, text: version && host === noteId ? text : text.slice(0, 800) };
      const etag = '"' + createHash("sha256").update(JSON.stringify([userId, target.owner_user_id, pointer, body])).digest("hex") + '"';
      if (validator === etag) return { etag, body: null };
      await recordDetailRead(db, { spaceId, viewerUserId: userId, resourceType: "space_object", resourceId: noteId });
      return { etag, body };
    });
  }

  async myNotes(userId: string, filter: MyNotesQuery): Promise<MyNotesPage> {
    return this.readMyNotes(userId, filter, false);
  }

  async personalFolderOrder(userId: string, folder: string) {
    return (await this.readMyNotes(userId, { personal_folder: folder }, true)).items;
  }

  /** The ids of all that match, for a view of what the list holds. */
  async myNoteIds(userId: string, filter: MyNotesQuery, homes = false): Promise<string[]> {
    return (await this.readMyNotes(userId, filter, true, homes)).items.map(row => row.id);
  }

  /** The Notes a place holds, by the folders directly below it, each with all of its own subfolders. */
  async myFolderCounts(userId: string, place: MyNotesPlace): Promise<MyNotesFolderCounts> {
    return withReadSnapshot(this.db, async db => {
      const repo = new PgKnowledgeRepository(db);
      const { folders, inbox, source_folders = [] } = await repo.myNotesOrganizer(userId);
      const all = [...folders, ...source_folders, ...(inbox ? [inbox] : [])];
      const top = place.project ? all.find(row => row.project_id === place.project && row.parent_id === null)?.id : place.folder ?? place.personal_folder;
      const counts: Record<string, number> = Object.create(null);
      const root = all.find(row => row.id === top);
      if (!root) return { counts };
      const child = new Map<string, string>();
      for (const row of all) if (row.parent_id === root.id && row.space_id === root.space_id) { child.set(row.id, row.id); counts[row.id] = 0; }
      for (const [id, owner] of child) for (const row of all) if (row.parent_id === id && !child.has(row.id)) child.set(row.id, owner);
      if (!child.size) return { counts };
      // A Note may be the home of one folder and an ordinary Note of another.
      const homes = new Map(all.flatMap(row => row.home_note_id && child.has(row.id) ? [[row.home_note_id, child.get(row.id)!] as const] : []));
      const { items } = await repo.readMyNotes(userId, { ...place, subfolders: "true" }, true, true);
      const held = await repo.placedIn(userId, root.space_id, [...child.keys()], items.map(row => row.id), Boolean(place.personal_folder));
      for (const [note, placed] of held) for (const owner of new Set(placed.map(id => child.get(id)!))) if (homes.get(note) !== owner) counts[owner]! += 1;
      return { counts };
    });
  }

  /** Which of these folders hold each Note, first the ones it is filed in, then those the person placed it in. */
  private async placedIn(userId: string, spaceId: string, folders: string[], notes: string[], personal: boolean): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (!notes.length || !folders.length) return found;
    const own = personal ? (await noteOrganizerState(this.db, userId)).folders ?? {} : {};
    const add = (note: string, folder: string) => {
      const held = found.get(note) ?? [];
      if (!held.includes(folder)) found.set(note, [...held, folder]);
    };
    const { rows } = await this.db.query<{ note_id: string; collection_id: string }>(
      `SELECT note_id, collection_id FROM note_collection_items
        WHERE space_id=$1 AND collection_id=ANY($2::varchar[]) AND note_id=ANY($3::varchar[]) ORDER BY created_at, collection_id`, [spaceId, folders, notes]);
    for (const row of rows) if (!own[row.collection_id]?.[row.note_id]?.removed) add(row.note_id, row.collection_id);
    if (personal) {
      const wanted = new Set(notes);
      for (const folder of folders) for (const [note, entry] of Object.entries(own[folder] ?? {})) if (!entry.removed && wanted.has(note)) add(note, folder);
    }
    return found;
  }

  /**
   * One page as the list shows it, or `all` that match, in the same order, with no word on who may edit them.
   * A folder or Project shows what is placed directly in it, or with `subfolders` also what is below. The home of a folder
   * shown is not one of its Notes: it stands above them. A search or a tag finds it, and `homes` keeps it in.
   */
  private async readMyNotes(userId: string, filter: MyNotesQuery, all: boolean, homes = false): Promise<MyNotesPage> {
    return withReadSnapshot(this.db, async db => {
      const state = await noteOrganizerState(db, userId);
      const spaces = await noteOrganizerSpaces(db, userId);
      const repo = new PgKnowledgeRepository(db);
      const personal = spaces.find(space => space.personal);
      const folder = filter.personal_folder;
      const within = filter.subfolders === "true";
      const personalFolders = folder && personal ? await repo.myPersonalFolders(userId, personal.id) : [];
      if (folder && !personalFolders.some(row => row.id === folder)) return { items: [], has_more: false };
      const personalSubtree = folder && within ? folderSubtree(personalFolders, [folder]) : [];
      const ranked = Boolean(folder && !within);
      let subtree: { space: string; folders: string[] } | undefined;
      const favoriteIds = Object.keys(state.favorites ?? {}).filter(id => state.favorites?.[id]);
      const starred = filter.view === "favorites" ? favoriteIds : filter.starred;
      if (starred?.length === 0) return { items: [], has_more: false };
      const start = filter.offset ?? 0;
      const end = start + (filter.limit ?? MY_NOTES_PAGE_SIZE);
      const items: MyNoteRow[] = [];
      for (const space of spaces) {
        if (filter.source && filter.source !== space.id) continue;
        const identity = { userId, spaceId: space.id };
        const projects = await repo.myNoteProjects(identity);
        const knownProjects = new Set(projects.map(project => project.id));
        if (filter.project && !knownProjects.has(filter.project)) continue;
        const collections = filter.folder || filter.project ? await repo.listVisibleNoteCollectionRows(identity) : [];
        const collection = filter.folder && collections.find(row => row.id === filter.folder && !row.is_hidden);
        if (filter.folder && !collection) continue;
        // A Project holds its own Notes, and those of another Project that are filed in its folders.
        const projectFolders = filter.project && !collection ? noteFolderSubtree(collections, filter.project) : [];
        const collectionFolders = collection && within ? folderSubtree(collections.filter(row => !row.is_hidden), [collection.id]) : [];
        const root = projectFolders.filter(id => collections.some(row => row.id === id && row.project_id === filter.project));
        const shown = folder ? within ? personalSubtree : [folder]
          : collection ? within ? collectionFolders : [collection.id] : within ? projectFolders : root;
        if (within && shown.length) subtree = { space: folder ? personal!.id : space.id, folders: shown };
        const finding = homes || filter.q || filter.tag || filter.starred;
        const own = shown.length && !finding ? await readableFolderHomes(db, identity) : undefined;
        const excludeIds = own && shown.flatMap(id => own.get(id) ?? []);
        const personalPlacement = ranked ? { folder: folder!, entries: state.folders?.[folder!] ?? {} } : undefined;
        const personalPlacements = folder && within
          ? Object.fromEntries(personalSubtree.map(id => [id, state.folders?.[id] ?? {}])) : undefined;
        const read = async (cursor: Pick<MyNotesQuery, "before" | "after_id" | "after_rank">, limit: number | null) => {
          const { rows } = await this.readNoteRows<Omit<MyNoteRow, "space_name" | "favorite" | "can_edit"> & { derived: boolean }>(
            db, identity, {
              collectionId: collection && !within ? collection.id : null,
              collectionIds: collection ? collectionFolders : within ? projectFolders : root, includeProjectNotes: !collection,
              ...(filter.project && !collection && !within && { unfiledOutside: projectFolders }), excludeIds, personalPlacements,
              projectId: filter.project ?? null, status: filter.status ?? "active",
              q: filter.q || null, personalPage: { ...filter, starred, ...cursor }, personalPlacement, limit, offset: 0,
            }, "personal",
          );
          // A Note of its own, with no provenance at all, has no Source to be withheld with.
          const readable = await sourceLineageReadableTargets(db, space.id, "note",
            rows.flatMap(row => row.derived ? [row.id] : []), { viewerUserId: userId });
          return { rows, kept: rows.filter(row => !row.derived || readable.has(row.id)) };
        };
        let found: Awaited<ReturnType<typeof read>>["kept"] = [];
        if (all || filter.sort) found = (await read({}, null)).kept;
        else {
          // Withheld Notes leave before the page is cut, title-only matches included: read on from the last row until it is
          // full, each time further, so that many withheld in a row cost few statements.
          let cursor = {}, limit = end + 1;
          for (;;) {
            const { rows, kept } = await read(cursor, limit);
            found.push(...kept);
            const last = rows.at(-1);
            if (!last || rows.length < limit || found.length > end) break;
            cursor = { before: last.updated_at, after_id: last.id, ...ranked && { after_rank: last.position! } };
            limit = Math.min(limit * 4, Math.max(limit, 500));
          }
        }
        for (const { derived: _derived, ...row } of found) items.push({
          ...row, project_id: row.project_id && knownProjects.has(row.project_id) ? row.project_id : null,
          space_name: space.name, favorite: state.favorites?.[row.id] === true, can_edit: false,
        });
      }
      items.sort((a, b) => {
        if (ranked && a.position !== b.position) return (a.position ?? 0) - (b.position ?? 0);
        if (a.updated_at !== b.updated_at) return a.updated_at < b.updated_at ? 1 : -1;
        return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
      });
      if (all) return { items, has_more: false };
      if (filter.sort) items.sort((a, b) => titleOrder.compare(a.title, b.title));
      const page = items.slice(start, end);
      const details = new Map(page.length ? (await db.query<{ id: string; excerpt: string; visibility: string; owner_user_id: string | null }>(
        `SELECT n.object_id AS id, so.visibility, so.owner_user_id, ${NOTE_EXCERPT_SQL("n", "so")} AS excerpt
           FROM notes n JOIN space_objects so ON so.id = n.object_id AND so.space_id = n.space_id
          WHERE n.object_id = ANY($1::varchar[])`, [page.map(row => row.id)],
      )).rows.map(row => [row.id, row]) : []);
      for (const row of page) Object.assign(row, details.get(row.id));
      if (subtree) {
        const held = await repo.placedIn(userId, subtree.space, subtree.folders, page.map(row => row.id), Boolean(folder));
        for (const row of page) { const at = held.get(row.id)?.[0]; if (at) row.folder_id = at; }
      }
      for (const spaceId of new Set(page.map(row => row.space_id))) {
        const own = page.filter(row => row.space_id === spaceId);
        const writable = await spaceObjectWriteDecisions(db, { userId, spaceId }, own.map(row => row.id));
        for (const row of own) row.can_edit = writable.get(row.id) === true;
      }
      return { items: page, has_more: items.length > end };
    });
  }

  private async myNoteProjects(identity: SpaceUserIdentity) {
    const { rows } = await this.db.query<{ id: string; name: string; space_id: string }>(
      "SELECT id, name, space_id FROM projects WHERE space_id = $1 AND deleted_at IS NULL ORDER BY name, id",
      [identity.spaceId],
    );
    const allowed = await accessibleProjectIds(this.db, identity.spaceId, identity.userId, rows.map(row => row.id));
    return rows.filter(row => allowed.has(row.id));
  }

  async myPersonalFolders(userId: string, spaceId: string): Promise<MyNotesFolder[]> {
    const rows = await this.listVisibleNoteCollectionRows({ userId, spaceId });
    const children = new Map<string | null, NoteCollectionRow[]>();
    for (const row of rows) {
      if (row.is_hidden) continue;
      const siblings = children.get(row.parent_id) ?? [];
      siblings.push(row);
      children.set(row.parent_id, siblings);
    }
    const folders: MyNotesFolder[] = [];
    const homes = await readableFolderHomes(this.db, { userId, spaceId });
    const walk = (parent: string | null, personalParent: string | null) => {
      for (const row of children.get(parent) ?? []) {
        if (row.project_id || row.system_role === "project") continue;
        const ordinary = row.system_role === "normal";
        if (ordinary) folders.push(myNotesFolder(row, null, personalParent, homes));
        walk(row.id, ordinary ? row.id : personalParent);
      }
    };
    // System shelves have their own workbench views. Keep their ordinary
    // descendants in the surrounding personal tree in the same order.
    walk(null, null);
    return folders;
  }

  async myNotesOrganizer(userId: string): Promise<MyNotesOrganizer> {
    return withReadSnapshot(this.db, async db => {
      const repo = new PgKnowledgeRepository(db);
      const state = await noteOrganizerState(db, userId);
      const spaces = await noteOrganizerSpaces(db, userId);
      const personal = spaces.find(space => space.personal);
      const folders = personal ? await repo.myPersonalFolders(userId, personal.id) : [];
      const source_folders: MyNotesFolder[] = [];
      let inbox: MyNotesFolder | undefined;
      const projects: MyNotesOrganizer["projects"] = [];
      for (const space of spaces) {
        const identity = { userId, spaceId: space.id };
        const visible = await repo.myNoteProjects(identity);
        const visibleIds = new Set(visible.map(row => row.id));
        const rows = await repo.listVisibleNoteCollectionRows(identity);
        const homes = await readableFolderHomes(db, identity);
        // Decorate only visible placements. A name is neither unique nor permanent.
        const workFolders = new Map(visible.length ? (await db.query<{ project_id: string; folder_id: string }>(
          `SELECT project_id, folder_id FROM project_work_doc_settings
            WHERE space_id=$1 AND project_id=ANY($2::varchar[]) AND folder_id IS NOT NULL`,
          [space.id, [...visibleIds]],
        )).rows.map(row => [row.project_id, row.folder_id] as const) : []);
        if (space.personal) {
          const shelf = rows.find(row => row.system_role === "inbox" && !row.project_id && !row.is_hidden);
          if (shelf) inbox = myNotesFolder(shelf, null, null);
        }
        const byId = new Map(rows.map(row => [row.id, row]));
        for (const row of rows) {
          if (row.is_hidden) continue;
          let ancestor: NoteCollectionRow | undefined = row;
          const visited = new Set<string>();
          while (ancestor && !ancestor.is_hidden && !ancestor.project_id && !visited.has(ancestor.id)) {
            visited.add(ancestor.id);
            ancestor = ancestor.parent_id ? byId.get(ancestor.parent_id) : undefined;
          }
          if (!space.personal && !ancestor && ["normal", "inbox"].includes(row.system_role)) {
            source_folders.push(myNotesFolder(row, null, row.parent_id, homes));
          }
          if (!ancestor?.project_id || ancestor.is_hidden || !visibleIds.has(ancestor.project_id)) continue;
          const folder = myNotesFolder(row, ancestor.project_id, row.id === ancestor.id ? null : row.parent_id, homes);
          if (workFolders.get(ancestor.project_id) === row.id) folder.work_docs = true;
          folders.push(folder);
        }
        for (const row of visible) {
          projects.push({ ...row, collapsed: false, hidden: false, pinned: false, shortcut: false, ...state.projects?.[row.id] });
        }
      }
      return { inbox, source_folders, personal_space_id: personal?.id ?? null, spaces: spaces.map(({ id, name }) => ({ id, name })), folders, projects };
    });
  }

  async isOrganizableNote(userId: string, target: MyNoteTarget): Promise<boolean> {
    return Boolean(await this.getNoteHead({ userId, spaceId: target.space_id }, target.id));
  }

  async accessibleFavoriteImports(userId: string, ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const candidates = await this.db.query<MyNoteTarget>(
      "SELECT object_id AS id, space_id FROM notes WHERE object_id = ANY($1::varchar[])", [ids],
    );
    const allowed: string[] = [];
    for (const row of candidates.rows) if (await this.isOrganizableNote(userId, row)) allowed.push(row.id);
    return allowed;
  }

  async listNotes(identity: SpaceUserIdentity, filters: NoteListFilters): Promise<Record<string, unknown>> {
    const db = this.db as Queryable & { connect?: unknown; release?: unknown };
    const ownsTransaction = typeof db.connect === "function" && typeof db.release !== "function";
    return withQueryableTransaction(db, async (tx) => {
      // The list's authorization, count, page and body hashes read one committed
      // snapshot. An existing transaction should supply the same read isolation.
      if (ownsTransaction) await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      return this.readNotePage(tx, identity, filters);
    });
  }

  async listNoteTreeEntries(identity: SpaceUserIdentity, collectionIds: string[] | null, after: string | null, noteId: string | null, limit = 1000) {
    const scan = this.noteTreeScan(identity, collectionIds, noteId, limit + 1);
    // A Note whose Source lineage the reader cannot read is not in the tree, as its
    // detail is not found. The scan continues past it, so a page holds `limit` readable
    // Notes when there are that many, and the cursor is always the last Note returned:
    // it never names a hidden Note, and it is offered only when a readable Note follows.
    const items: NoteTreeRow[] = [];
    let from = after, more = false;
    scanning: for (;;) {
      const rows = (await scan(from)).rows;
      const readable = await sourceLineageReadableTargets(this.db, identity.spaceId, "note", rows.map(row => row.id), { viewerUserId: identity.userId });
      for (const row of rows) {
        if (!readable.has(row.id)) continue;
        if (items.length === limit) { more = true; break scanning; }
        items.push(row);
      }
      if (rows.length <= limit) break;
      from = rows[rows.length - 1]!.id;
    }
    return { items, next_cursor: more ? items[items.length - 1]!.id : null };
  }

  /**
   * One bounded batch of the tree for the Web personal Assistant's model (`notesModelPage`): the tree's own scope and
   * order, at most `size` Notes read from after `after` — one statement, never a scan on past Notes whose Source lineage
   * the reader cannot read. Those are left out of `items` as the tree leaves them out, judged on this batch alone;
   * `scanned` counts every Note read, them included, and `last` is the last one read (where a next batch starts), so the
   * caller's budget bounds the rows read and judged, however densely the tree holds unreadable Notes. "Read" means
   * returned to the server: the statement's plan may examine more rows than `size` before it returns them.
   */
  async noteTreeModelBatch(identity: SpaceUserIdentity, collectionIds: string[] | null, after: string | null, noteId: string | null, size: number) {
    const rows = (await this.noteTreeScan(identity, collectionIds, noteId, size)(after)).rows;
    const readable = await sourceLineageReadableTargets(this.db, identity.spaceId, "note", rows.map(row => row.id), { viewerUserId: identity.userId });
    return { items: rows.filter(row => readable.has(row.id)), scanned: rows.length, last: rows.at(-1)?.id ?? null };
  }

  /** The tree's statement: at most `rows` readable-folder Notes in id order after a cursor, with their placements. */
  private noteTreeScan(identity: SpaceUserIdentity, collectionIds: string[] | null, noteId: string | null, rows: number) {
    const { where, params } = buildNoteScope(identity, {
      collectionId: null, collectionIds: null, projectId: null, status: "active", q: null,
    });
    const target = noteId ? ` AND n.object_id = $${params.push(noteId)}` : "";
    const scope = collectionIds?.length ? `AND EXISTS (
      SELECT 1 FROM note_collection_items ns JOIN readable_folders f ON f.id = ns.collection_id
       WHERE ns.space_id = n.space_id AND ns.note_id = n.object_id AND ns.collection_id = ANY($${params.push(collectionIds)}::varchar[]))` : "";
    const cursorSlot = params.push(null), limitSlot = params.push(rows);
    // Only metadata shown in the tree. Authorize each folder once per page, including
    // other placements of a multi-filed note. No excerpt, hash or body is projected.
    return (from: string | null) => this.db.query<NoteTreeRow>(
      `WITH readable_folders AS MATERIALIZED (
         SELECT folder.id FROM note_collections folder WHERE folder.space_id = $1 AND ${noteCollectionReadableSql("folder.id", "folder.space_id", "$2")}
       ), selected AS (
         SELECT n.object_id AS id, n.space_id, so.title, n.status, so.updated_at FROM ${NOTE_FROM}
         ${where} AND ($${cursorSlot}::varchar IS NULL OR n.object_id > $${cursorSlot}::varchar)${target} ${scope}
         ORDER BY n.object_id LIMIT $${limitSlot}
       )
       SELECT s.id, s.title, s.status, s.updated_at, COALESCE((
         SELECT json_agg(json_build_object('collection_id', p.collection_id, 'sort_order', p.sort_order)
                  ORDER BY p.created_at, p.collection_id)
           FROM note_collection_items p JOIN readable_folders f ON f.id = p.collection_id
          WHERE p.space_id = s.space_id AND p.note_id = s.id
       ), '[]'::json) AS placements FROM selected s ORDER BY s.id`, params.map((value, index) => index === cursorSlot - 1 ? from : value),
    );
  }

  async evaluateNoteQuery(identity: SpaceUserIdentity, definition: NoteQueryRequest): Promise<NoteQueryResult> {
    return withQueryableTransaction(this.db, async (tx) => {
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      await tx.query("SET LOCAL statement_timeout = '4s'");
      if ('host_note_id' in definition) {
        const host = await tx.query(
          `SELECT 1 FROM ${NOTE_FROM}
            WHERE n.object_id = $1 AND n.space_id = $2 AND n.status <> 'deleted' AND so.deleted_at IS NULL
              AND ${contentFullReadSql("space_object", "so", "$3")}`,
          [definition.host_note_id, identity.spaceId, identity.userId],
        );
        if (!host.rows.length || !(await sourceLineageReadable(
          tx, identity.spaceId, "note", [definition.host_note_id], { viewerUserId: identity.userId },
        ))) throw new HttpError(404, "Note query unavailable");
      }
      if (definition.project_id && !(await accessibleProjectIds(
        tx, identity.spaceId, identity.userId, [definition.project_id],
      )).has(definition.project_id)) return { items: [], has_more: false };

      const hosted = "host_note_id" in definition;
      const items: NoteQueryResult["items"] = [];
      const limit = NOTE_QUERY_RESULT_LIMIT + 1;
      for (let offset = 0; items.length < limit; offset += limit) {
        const { rows } = await this.readNoteRows<NoteQueryResult["items"][number]>(tx, identity, {
          status: definition.status, projectId: definition.project_id, collectionId: definition.collection_id,
          collectionIds: null, reviewSharedNotes: !hosted, q: definition.q, limit, offset,
        }, "summary");
        const lineage = await sourceLineageReadableTargets(tx, identity.spaceId, "note", rows.map(row => row.id), {
          viewerUserId: identity.userId,
        });
        for (const row of rows) {
          if (hosted && !lineage.has(row.id)) continue;
          items.push({ ...row, excerpt: lineage.has(row.id) ? row.excerpt : null });
        }
        if (rows.length < limit) break;
      }
      return { items: items.slice(0, NOTE_QUERY_RESULT_LIMIT), has_more: items.length > NOTE_QUERY_RESULT_LIMIT };
    });
  }

  private async readNotePage(db: Queryable, identity: SpaceUserIdentity, filters: NoteListFilters): Promise<Record<string, unknown>> {
    const { rows, total } = await this.readNoteRows<WithAccessLevel<NoteSummaryRow>>(db, identity, filters, "page");
    const bodyReadable = await sourceLineageReadableTargets(db, identity.spaceId, "note", rows.map((row) => row.id), { viewerUserId: identity.userId });
    // A Note whose lineage is hidden keeps its title only: its excerpt is derived text, as in a Note query.
    return page(rows.map((row) => noteSummaryOut(bodyReadable.has(row.id) ? row : { ...row, effective_access_level: "summary", excerpt: null })), total, filters.limit, filters.offset);
  }

  /**
   * One bounded batch of the browser's Note list for the Web personal Assistant's model (`notesModelPage`): the list's
   * own scope, filters and order, at most `limit` candidate Notes from `offset`, in one statement and with no count of
   * the matches. A text query matches in that statement by title or body; a body-only match whose Source lineage the
   * reader cannot read is left out of `items` as the browser's list leaves it out, judged on this batch's rows alone,
   * never on every match. `scanned` counts every candidate read, those included, so the caller's budget bounds the rows
   * read and judged. Rows are the list's own (`noteSummaryOut`, a hidden lineage's excerpt withheld). The bound is on
   * the candidates returned and judged here; the statement's plan may examine more rows than `limit` to find them.
   */
  async noteListModelBatch(identity: SpaceUserIdentity, filters: NoteListFilters): Promise<{ items: Record<string, unknown>[]; scanned: number }> {
    const { where: scope, params } = buildNoteScope(identity, filters);
    let where = `${scope} AND ${publicToAgentsNoteSql("n.space_id", "n.object_id")}`, matched = "";
    if (filters.q) {
      const slot = `$${params.push(`%${escapeLikePattern(filters.q)}%`)}`;
      const titleMatch = `so.title ILIKE ${slot} ESCAPE '\\'`;
      where = `${where} AND (${titleMatch} OR ${bodyMatchSql("n.plain_text", slot, "$2")})`;
      // What `readNoteRows` judges a body-only match by: matched by its title, or carrying any provenance edge.
      matched = `, (${titleMatch}) IS TRUE AS model_title_match, EXISTS (
          SELECT 1 FROM provenance_links pl
           WHERE pl.space_id = n.space_id AND pl.target_type = 'note' AND pl.target_id = n.object_id
        ) AS model_lineaged`;
    }
    type Row = WithAccessLevel<NoteSummaryRow> & { model_title_match?: boolean; model_lineaged?: boolean };
    const { rows } = await this.db.query<Row>(
      `SELECT ${noteColumnsWithAccess("$2", "list")}${matched}
         FROM ${NOTE_FROM}
         ${notePlacementsJoin("$2")}
         ${noteMembershipJoin(filters)}
        ${where}
        ORDER BY ${noteListOrder(filters)}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    const readable = await sourceLineageReadableTargets(this.db, identity.spaceId, "note", rows.map(row => row.id), { viewerUserId: identity.userId });
    const items = rows
      .filter(row => !filters.q || row.model_title_match || !row.model_lineaged || readable.has(row.id))
      .map(({ model_title_match: _title, model_lineaged: _lineaged, ...row }) =>
        noteSummaryOut(readable.has(row.id) ? row : { ...row, effective_access_level: "summary", excerpt: null }));
    return { items, scanned: rows.length };
  }

  /** `limit` null reads every match at once. */
  private async readNoteRows<Row extends { id: string }>(db: Queryable, identity: SpaceUserIdentity, filters: NoteScopeFilters & { limit: number | null; offset: number }, projection: "page" | "summary" | "personal") {
    const { where: scope, params } = buildNoteScope(identity, filters);
    const membershipJoin = noteMembershipJoin(filters);
    let where = scope;
    if (projection === "summary" && !filters.reviewSharedNotes) where += ` AND (${spaceObjectAccessLevelSql("$2")}) = 'full'`;
    if (filters.q) {
      const slot = `$${params.push(`%${escapeLikePattern(filters.q)}%`)}`;
      const titleMatch = `so.title ILIKE ${slot} ESCAPE '\\'`;
      const bodyMatch = bodyMatchSql("n.plain_text", slot, "$2");
      const candidates = await db.query<{ id: string }>(
        `SELECT n.object_id AS id
           FROM ${NOTE_FROM} ${membershipJoin}
          ${scope} AND (${titleMatch}) IS NOT TRUE AND ${bodyMatch}
            -- Any provenance edge: a Note derived from a Note, Artifact or Memory entry carries that record's lineage.
            AND EXISTS (
              SELECT 1 FROM provenance_links pl
               WHERE pl.space_id = n.space_id AND pl.target_type = 'note' AND pl.target_id = n.object_id
            )`,
        params,
      );
      const ids = candidates.rows.map((row) => row.id);
      const readable = await sourceLineageReadableTargets(db, identity.spaceId, "note", ids, { viewerUserId: identity.userId });
      const denied = ids.filter((id) => !readable.has(id));
      const lineage = denied.length ? ` AND n.object_id <> ALL($${params.push(denied)}::varchar[])` : "";
      where += ` AND (${titleMatch} OR (${bodyMatch}${lineage}))`;
    }
    const total = projection === "page" ? await db.query<{ total: string }>(
      `SELECT count(DISTINCT n.object_id)::text AS total
         FROM ${NOTE_FROM}
         ${membershipJoin}
        ${where}`,
      params,
    ) : null;
    const columns = projection === "personal"
      ? `n.object_id AS id, n.space_id, so.title, so.primary_project_id AS project_id, n.status, n.version,
          (${spaceObjectAccessLevelSql("$2")}) = 'full' AS can_read_content,
          CASE WHEN n.status_before_trash = 'archived' THEN 'archived' ELSE 'active' END AS restore_status,
          ${filters.personalPlacement ? "personal_position.rank" : "NULL"} AS position,
          EXISTS (
            SELECT 1 FROM provenance_links pl
             WHERE pl.space_id = n.space_id AND pl.target_type = 'note' AND pl.target_id = n.object_id
          ) AS derived,
          to_char(so.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at`
      : projection === "page" ? noteColumnsWithAccess("$2", "list") : "n.object_id AS id, so.title, so.summary AS excerpt, n.status";
    const rows = await db.query<Row>(
      `SELECT ${columns}
         FROM ${NOTE_FROM}
         ${projection === "page" ? notePlacementsJoin("$2") : ""}
         ${membershipJoin}
        ${where}
        ORDER BY ${noteListOrder(filters)}
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, filters.limit, filters.offset],
    );
    return { rows: rows.rows, total: countFromRow(total?.rows[0]) };
  }

  async listNoteCollections(identity: SpaceUserIdentity, withHomes = false): Promise<Record<string, unknown>[]> {
    const homes = withHomes ? await readableFolderHomes(this.db, identity) : undefined;
    return (await this.listVisibleNoteCollectionRows(identity)).map(row => {
      const home = homes?.get(row.id);
      return { ...noteCollectionOut(row), ...(home && { home_note_id: home }) };
    });
  }

  private async listVisibleNoteCollectionRows(identity: SpaceUserIdentity): Promise<NoteCollectionRow[]> {
    const rows = await this.db.query<NoteCollectionRow>(
      `SELECT ${NOTE_COLLECTION_COLUMNS}
         FROM note_collections
        WHERE space_id = $1
        ORDER BY sort_order ASC, created_at ASC, id ASC`,
      [identity.spaceId],
    );
    const readableProjects = await accessibleProjectIds(
      this.db,
      identity.spaceId,
      identity.userId,
      rows.rows.map((row) => row.project_id),
    );
    const byId = new Map(rows.rows.map((row) => [row.id, row]));
    const owningProject = (row: NoteCollectionRow): string | null => {
      const visited = new Set<string>();
      let current: NoteCollectionRow | undefined = row;
      while (current) {
        if (visited.has(current.id)) return null;
        visited.add(current.id);
        if (current.project_id) return current.project_id;
        current = current.parent_id ? byId.get(current.parent_id) : undefined;
      }
      return null;
    };

    // Project folders and every descendant inherit the Project ACL. Without
    // this filter, the global Notes tree reveals private Project names and
    // folder structure to every member of the Space.
    return rows.rows.filter((row) => {
      const projectId = owningProject(row);
      return !projectId || readableProjects.has(projectId);
    });
  }

  async createNoteCollection(
    identity: SpaceUserIdentity,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parentId = optionalString(body.parent_id);
    if (parentId) {
      await this.requireNoteCollection(identity, parentId);
      const projectId = await projectOwningCollection(this.db, identity.spaceId, parentId);
      if (projectId) {
        await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
      }
    }
    const requestedSortOrder = numberValue(body.sort_order);
    let sortOrder = requestedSortOrder;
    if (sortOrder === null) {
      // The route runs this method inside a transaction. A parent-scoped
      // advisory lock prevents concurrent creates into an empty sibling list
      // from receiving the same append position.
      await this.db.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`note-collection-order:${identity.spaceId}:${parentId ?? "root"}`],
      );
      const next = await this.db.query<{ sort_order: number }>(
        `SELECT COALESCE(MAX(sort_order), -1) + 1 AS sort_order
           FROM note_collections
          WHERE space_id = $1
            AND parent_id IS NOT DISTINCT FROM $2`,
        [identity.spaceId, parentId],
      );
      sortOrder = next.rows[0]?.sort_order ?? 0;
    }
    const now = new Date().toISOString();
    const result = await this.db.query<NoteCollectionRow>(
      `INSERT INTO note_collections (
         id, space_id, parent_id, name, system_role, sort_order,
         is_system, is_hidden, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'normal', $5,
         false, false, $6, $6
       )
       RETURNING ${NOTE_COLLECTION_COLUMNS}`,
      [
        optionalString(body.id) ?? randomUUID(),
        identity.spaceId,
        parentId,
        requiredString(body.name, "name"),
        sortOrder,
        now,
      ],
    );
    const homeNote = optionalString(body.home_note_id);
    if (homeNote) await moveNoteIntoOwnFolder(this.db, identity, homeNote, result.rows[0]!.id, parentId ?? null);
    return noteCollectionOut(result.rows[0]!);
  }

  /**
   * Whether `candidateId` sits at or below `ancestorId`, walking up from the
   * candidate. UNION deduplicates visited rows even in an already cyclic tree.
   */
  private async isDescendantNoteCollection(spaceId: string, candidateId: string, ancestorId: string): Promise<boolean> {
    const result = await this.db.query<{ found: boolean }>(
      `WITH RECURSIVE ancestry AS (
         SELECT id, parent_id
           FROM note_collections
          WHERE id = $2 AND space_id = $1
         UNION
         SELECT parent.id, parent.parent_id
           FROM note_collections parent
           JOIN ancestry ON parent.id = ancestry.parent_id
          WHERE parent.space_id = $1
       )
       SELECT EXISTS (SELECT 1 FROM ancestry WHERE id = $3) AS found`,
      [spaceId, candidateId, ancestorId],
    );
    return result.rows[0]?.found === true;
  }

  async updateNoteCollection(
    identity: SpaceUserIdentity,
    collectionId: string,
    body: Record<string, unknown>,
    expectedUpdatedAt?: string,
  ): Promise<Record<string, unknown>> {
    const current = await this.getNoteCollectionRow(identity, collectionId);
    if (!current) throw new HttpError(404, "Note collection not found");
    if (expectedUpdatedAt !== undefined && dateIso(current.updated_at) !== expectedUpdatedAt)
      throw new NoteObjectError(409, "Folder changed since it was downloaded");
    const currentProjectId = await projectOwningCollection(this.db, identity.spaceId, collectionId);
    if (currentProjectId) {
      await assertProjectWriter(this.db, identity.spaceId, currentProjectId, identity.userId);
    }
    if (current.is_system && Object.hasOwn(body, "system_role")) {
      throw new NoteObjectError(422, "system_role cannot be changed");
    }
    // System folders (Inbox/Archive/each project's notes folder) are exempt
    // from client-side drag affordances via isProtectedCollection(), but that
    // is UI-only — enforce it here too so the invariant holds regardless of
    // caller.
    if (current.is_system && Object.hasOwn(body, "parent_id") && optionalString(body.parent_id) !== current.parent_id) {
      throw new NoteObjectError(422, "System folders cannot be moved");
    }
    const parentId = Object.hasOwn(body, "parent_id")
      ? optionalString(body.parent_id)
      : current.parent_id;
    if (parentId === collectionId) throw new NoteObjectError(422, "parent_id cannot reference the same collection");
    if (parentId) await this.requireNoteCollection(identity, parentId);
    // Nothing in the database stops a cycle, and a folder in one has no path
    // to the root: every note below it disappears from the tree.
    if (parentId && await this.isDescendantNoteCollection(identity.spaceId, parentId, collectionId)) {
      throw new NoteObjectError(422, "parent_id cannot reference a descendant of the collection");
    }
    if (parentId !== current.parent_id) {
      const nextProjectId = current.project_id
        ?? (parentId ? await projectOwningCollection(this.db, identity.spaceId, parentId) : null);
      if (currentProjectId !== nextProjectId) {
        throw new NoteObjectError(422, "Folders cannot be moved into or out of a Project notes workspace");
      }
    }

    const now = new Date().toISOString();
    const result = await this.db.query<NoteCollectionRow>(
      `UPDATE note_collections
          SET parent_id = $3,
              name = COALESCE($4, name),
              sort_order = COALESCE($5::int, sort_order),
              is_hidden = COALESCE($6::boolean, is_hidden),
              updated_at = GREATEST($7::timestamptz, updated_at + interval '1 millisecond')
        WHERE id = $1 AND space_id = $2
        RETURNING ${NOTE_COLLECTION_COLUMNS}`,
      [
        collectionId,
        identity.spaceId,
        parentId,
        optionalString(body.name),
        numberValue(body.sort_order),
        typeof body.is_hidden === "boolean" ? body.is_hidden : null,
        now,
      ],
    );
    const renamed = result.rows[0]!;
    if (renamed.name !== current.name && current.home_note_id && current.system_role === "normal") await this.titleHomeAfterFolder(identity, current.home_note_id, renamed.name);
    return noteCollectionOut(renamed);
  }

  /** The home takes its folder's new name, unless it is someone else's Note that the person cannot edit. */
  private async titleHomeAfterFolder(identity: SpaceUserIdentity, noteId: string, title: string): Promise<void> {
    if ((await spaceObjectWriteDecisions(this.db, identity, [noteId])).get(noteId) !== true) return;
    await withNoteWrites(this.db, async scope => {
      const { rowCount } = await scope.db.query(`UPDATE space_objects so SET title=$3, updated_at=now()
        WHERE so.space_id=$1 AND so.id=$2 AND so.title<>$3 AND EXISTS (SELECT 1 FROM note_collections c
          JOIN note_collection_items i ON i.collection_id=c.id AND i.space_id=c.space_id AND i.note_id=c.home_note_id
          JOIN notes n ON n.object_id=c.home_note_id AND n.space_id=c.space_id AND n.status='active'
          WHERE c.space_id=$1 AND c.home_note_id=$2) AND so.deleted_at IS NULL`, [identity.spaceId, noteId, title]);
      if (rowCount) await scope.touch(identity.spaceId, noteId, identity.userId);
    });
  }

  /**
   * The Project's notes folder, created on first use. Notes are a
   * Project-level surface, so the folder cannot depend on the Research Area
   * having been opened. Creating it is a write to the Project.
   */
  async ensureProjectNotesCollection(
    identity: SpaceUserIdentity,
    projectId: string,
  ): Promise<Record<string, unknown>> {
    await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM note_collections WHERE space_id = $1 AND project_id = $2`,
      [identity.spaceId, projectId],
    );
    let collectionId = existing.rows[0]?.id;
    if (!collectionId) {
      await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
      collectionId = await withQueryableTransaction(this.db, (tx) =>
        ensureProjectNotesFolder(tx, identity.spaceId, projectId));
    }
    const row = await this.getNoteCollectionRow(identity, collectionId);
    if (!row) throw new HttpError(404, "Note collection not found");
    return noteCollectionOut(row);
  }

  /**
   * Deletes a folder. Its subfolders move up to its parent, so they stay in
   * the same Project subtree (the database's own `ON DELETE SET NULL` would
   * push them to the root and out of the Project). Its placements go with it,
   * and a note that would be left without its required entry refuses the
   * whole delete — the person moves or deletes that note first. The folder's
   * home moves up instead, and with `keepNotes` every note in it does.
   *
   * Runs inside the route's transaction: the note locks and the invariant
   * check have to see the same rows the delete removes.
   */
  async deleteNoteCollection(identity: SpaceUserIdentity, collectionId: string, expectedUpdatedAt?: string, keepNotes = false) {
    const current = await this.getNoteCollectionRow(identity, collectionId);
    if (!current) throw new HttpError(404, "Note collection not found");
    if (expectedUpdatedAt !== undefined && dateIso(current.updated_at) !== expectedUpdatedAt)
      throw new NoteObjectError(409, "Folder changed since it was downloaded");
    const projectId = await projectOwningCollection(this.db, identity.spaceId, collectionId);
    if (projectId) {
      await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    }
    if (current.is_system) throw new NoteObjectError(422, "System note collections cannot be deleted");
    // Folder rows before note rows (`notePlacementInvariant`): the folder and
    // the subfolders this moves, so a reorder or placement holding them
    // waits here rather than after this has taken the notes it needs.
    const lockedFolders = await this.db.query<Pick<NoteCollectionRow, "id" | "updated_at">>(
      `SELECT id, updated_at FROM note_collections
        WHERE space_id = $1 AND (id = $2 OR parent_id = $2)
        ORDER BY id ASC
        FOR UPDATE`,
      [identity.spaceId, collectionId],
    );
    const timestamps = new Map(lockedFolders.rows.map(row => [row.id, dateIso(row.updated_at)]));
    if (!timestamps.has(collectionId)) throw new HttpError(404, "Note collection not found");
    if (timestamps.get(collectionId) !== dateIso(current.updated_at))
      throw new NoteObjectError(409, "Folder changed since it was downloaded");
    const placed = await this.db.query<{ note_id: string }>(
      `SELECT note_id FROM note_collection_items WHERE space_id = $1 AND collection_id = $2`,
      [identity.spaceId, collectionId],
    );
    const staying = placed.rows.map(row => row.note_id).filter(note => keepNotes || note === current.home_note_id);
    const above = staying.length || keepNotes ? await placeAfterFolder(this.db, identity.spaceId, current.parent_id) : null;
    const lockedNotes = await lockNotesForPlacementChange(
      this.db, identity.spaceId, placed.rows.map((row) => row.note_id),
    );
    await moveNotesOutOfFolder(this.db, identity, collectionId, current.parent_id, above, staying, keepNotes);
    const reparented = await this.db.query<Pick<NoteCollectionRow, "id" | "project_id" | "updated_at">>(
      `UPDATE note_collections SET parent_id = $3, updated_at = GREATEST($4::timestamptz, updated_at + interval '1 millisecond')
        WHERE space_id = $1 AND parent_id = $2
        RETURNING id, project_id, updated_at`,
      [identity.spaceId, collectionId, current.parent_id, new Date().toISOString()],
    );
    await this.db.query(
      `DELETE FROM note_collections WHERE id = $1 AND space_id = $2`,
      [collectionId, identity.spaceId],
    );
    await assertNoteEntryInvariant(this.db, identity.spaceId, lockedNotes);
    // An independently owned Project root may be moved as a side effect
    // even when the caller can only access its parent folder.
    return reparented.rows.filter(row => !row.project_id)
      .map(row => ({ id: row.id, before: timestamps.get(row.id)!, after: dateIso(row.updated_at) }));
  }

  /**
   * `logRead: false` for a redisplay of a Note already read: its detail read is not logged again (B11).
   * `textAsFallback` omits `plain_text` when `content_json` holds the body, for a reader that asked for it.
   * `withoutBody`: an editor that holds the body it just saved reads the rest, under the same access checks.
   */
  async getNote(identity: SpaceUserIdentity, noteId: string, options: {
    logRead?: boolean; editor?: "personal" | "project"; textAsFallback?: boolean; withoutBody?: boolean;
  } = {}): Promise<Record<string, unknown> | null> {
    const personal = options.editor === "personal", withoutBody = Boolean(options.editor && options.withoutBody);
    const head = withoutBody ? await this.getNoteHead(identity, noteId, personal) : null;
    const row = withoutBody ? head && { ...head, content_json: null, plain_text: null } : await this.getNoteRow(identity, noteId, personal);
    if (!row) return null;
    if (options.logRead !== false) await recordDetailRead(this.db, {
      spaceId: identity.spaceId,
      viewerUserId: identity.userId,
      resourceType: "space_object",
      resourceId: noteId,
    });
    if (!options.editor) return noteOut(row, identity.userId);
    if (row.effective_access_level !== "full") return { ...noteOut(row, identity.userId), current_user_can_edit: false };
    let canEdit = false;
    try {
      await assertWritableSpaceObject(this.db, identity, noteId, "Note not found");
      canEdit = true;
    } catch (error) {
      if (!(error instanceof HttpError && [403, 404].includes(error.statusCode))) throw error;
    }
    const { plain_text, ...note } = noteOut(row, identity.userId);
    if (withoutBody) {
      const { content_json: _notRead, ...rest } = note;
      return { ...rest, current_user_can_edit: canEdit };
    }
    return {
      ...note, current_user_can_edit: canEdit,
      ...(!(options.textAsFallback && hasDocumentBody(note.content_json)) && { plain_text }),
    };
  }

  async readableNotePropertyTargets(identity: SpaceUserIdentity, rows: Record<string, StoredNoteProperty>[], agent = false) {
    const ids = [...new Set(rows.flatMap(values => Object.values(values).flatMap(value =>
      value.definition.kind === "note" && typeof value.value === "string" ? [value.value] : [])))];
    if (!ids.length) return new Map<string, string>();
    const { rows: candidates } = await this.db.query<{ id: string; title: string }>(`SELECT o.id,o.title
      FROM space_objects o JOIN notes n ON n.space_id=o.space_id AND n.object_id=o.id
      WHERE o.space_id=$1 AND o.id=ANY($3::varchar[]) AND o.deleted_at IS NULL AND n.status IN ('active','archived')
        AND ${contentFullReadSql("space_object", "o", "$2")}
        ${agent ? `AND ${publicToAgentsNoteSql("o.space_id", "o.id")}` : ""}`, [identity.spaceId, identity.userId, ids]);
    const lineage = () => sourceLineageReadableTargets(this.db, identity.spaceId, "note", candidates.map(row => row.id), { viewerUserId: identity.userId });
    const allowed = await (agent ? asNoteAgentReader({}, lineage) : lineage());
    return new Map(candidates.filter(row => allowed.has(row.id)).map(row => [row.id, row.title]));
  }

  async getAgentNoteMetadata(identity: SpaceUserIdentity, noteId: string) {
    const { readNoteMetadataProjection } = await import("./noteMetadataProjection.js");
    return readNoteMetadataProjection(this.db, identity, noteId, values => this.readableNotePropertyTargets(identity, [values], true));
  }

  async createNote(identity: SpaceUserIdentity, body: Record<string, unknown>, createdByRunId?: string): Promise<Record<string, unknown>> {
    const noteId = await withNoteWrites(this.db, async (scope) => {
      if (createdByRunId && (body.note_type_id || body.template_id)) throw new NoteObjectError(422, "Only people can classify a new Note");
      if (body.template_id && (body.content_json || optionalString(body.plain_text))) {
        throw new NoteObjectError(422, "A template can only fill an empty Note");
      }
      const defaults = await noteCreationDefaults(scope.db, identity.spaceId, optionalString(body.note_type_id), optionalString(body.template_id));
      const created = await scope.create({ ...this.noteInsertFrom(identity, body), ...defaults, createdByRunId });
      if (body.folder_home) {
        const project = optionalString(body.primary_project_id);
        const folder = optionalString(body.collection_id) ?? (project ? await ensureProjectNotesFolder(scope.db, identity.spaceId, project) : null);
        if (!folder) throw new NoteObjectError(422, "Name the folder this note is the home of");
        await bindFolderHome(scope.db, identity.spaceId, folder, created.id);
      }
      return created.id;
    });
    return (await this.getNote(identity, noteId))!;
  }

  /** Shared by `createNote` and the jot path, which differ only in their body. */
  private noteInsertFrom(identity: SpaceUserIdentity, body: Record<string, unknown>): NoteInsert {
    const doc = body.content_json == null ? {} : optionalObject(body.content_json) ?? invalidNoteBody();
    if (body.content_json != null && doc.type !== "doc") invalidNoteBody();
    return {
      spaceId: identity.spaceId,
      actor: { userId: identity.userId },
      title: requiredString(body.title, "title"),
      summary: optionalString(body.excerpt) ?? undefined,
      visibility: body.visibility === "private" ? "private" : "space_shared",
      doc,
      // Preserve null for an empty ordinary Note. The writer always derives
      // reference-bearing text from the sanitized document.
      plainText: optionalString(body.plain_text) ?? (body.content_json && body.plain_text === undefined ? undefined : null),
      contentFormat: optionalString(body.content_format) ?? "markdown",
      contentSchemaVersion: numberValue(body.content_schema_version),
      primaryProjectId: optionalString(body.primary_project_id),
      createdFromActivityId: optionalString(body.created_from_activity_id),
      collectionId: optionalString(body.collection_id),
    };
  }

  /**
   * Answers what the write itself knows, not the Note read back: a caller that shows it reads it under its own access.
   * `stored`: the body as the database holds it, when this update wrote one.
   */
  async updateNote(identity: SpaceUserIdentity, noteId: string, body: Record<string, unknown>): Promise<{
    id: string; space_id: string; version: number; stored?: NoteContentRow;
  }> {
    await this.requireWritableNote(identity, noteId);
    const now = new Date().toISOString();
    const status = optionalString(body.status);
    if (status && !NOTE_STATUSES.has(status)) throw new NoteObjectError(422, "invalid note status");
    // Binding a note to a Project is a write to that Project — see the note
    // writer. Checked here rather than inside the update statement because the
    // whole request has to be refused before any of it lands.
    const movedToProject = Object.hasOwn(body, "primary_project_id") ? optionalString(body.primary_project_id) : null;
    if (movedToProject) await assertProjectWriter(this.db, identity.spaceId, movedToProject, identity.userId);
    const updated = await withNoteWrites(this.db, async (scope) => {
      const stored = await this.applyNoteUpdate(scope, identity, noteId, body, status, now);
      const version = stored?.version ?? (await scope.db.query<{ version: number }>(
        "SELECT version FROM notes WHERE object_id=$1 AND space_id=$2", [noteId, identity.spaceId])).rows[0]!.version;
      return { id: noteId, space_id: identity.spaceId, version, ...(stored && { stored }) };
    });
    // Editing another person's Note is on that person's access log, also when nothing is read back (B11).
    await recordDetailRead(this.db, {
      spaceId: identity.spaceId, viewerUserId: identity.userId, resourceType: "space_object", resourceId: noteId,
    });
    return updated;
  }

  /** The body of {@link updateNote}, inside the note write scope. */
  private async applyNoteUpdate(
    scope: NoteWriteScope,
    identity: SpaceUserIdentity,
    noteId: string,
    body: Record<string, unknown>,
    status: string | null | undefined,
    now: string,
  ): Promise<NoteContentRow | null> {
    let stored: NoteContentRow | null = null;
    // Folder before note (`notePlacementInvariant`): the root update below
    // locks the note row, and a folder named here is pinned before that.
    const collectionId = optionalString(body.collection_id);
    if (collectionId) await requireNoteCollectionRow(scope.db, identity.spaceId, collectionId);
    const title = optionalString(body.title);
    if (title) await lockFolderOfHome(scope.db, identity.spaceId, noteId);
    const previous = status || Object.hasOwn(body, "primary_project_id")
      ? (await lockNotesForPlacementChange(scope.db, identity.spaceId, [noteId]))[0] : undefined;
    // A delete/restore or Project transition can leave the body version
    // unchanged. Fence older offline bases even if the user later moves back.
    if (previous && ((status && status !== previous.status) ||
        (Object.hasOwn(body, "primary_project_id") && (optionalString(body.primary_project_id) ?? null) !== previous.primary_project_id))) {
      await scope.db.query("UPDATE note_offline_bases SET generation=$2 WHERE note_id=$1 AND version=(SELECT MAX(version) FROM note_offline_bases WHERE note_id=$1)", [noteId, randomUUID()]);
    }
    const restoring = status && status !== "deleted" && (previous?.status === "deleted" || (previous?.status === "archived" && status === "active"));
    if (restoring) {
      if (Object.hasOwn(body, "primary_project_id") && optionalString(body.primary_project_id) !== previous.primary_project_id) {
        throw new NoteObjectError(422, "Restore cannot change the owning Project");
      }
      if (collectionId && await projectOwningCollection(scope.db, identity.spaceId, collectionId) !== previous.primary_project_id) {
        throw new NoteObjectError(422, "Choose a folder in the original Project");
      }
      if (previous.primary_project_id) await assertProjectWriter(scope.db, identity.spaceId, previous.primary_project_id, identity.userId);
    }
    await scope.db.query(
      `WITH obj AS (
         UPDATE space_objects
            SET title = COALESCE($3, title),
                summary = CASE WHEN $6::boolean THEN $7 ELSE summary END,
                primary_project_id = CASE WHEN $9::boolean THEN $10 ELSE primary_project_id END,
                -- A status change sets its own timestamp and clears the other:
                -- restoring a note must clear deleted_at, or the purge, which
                -- reads only that column, destroys a note in use.
                archived_at = CASE WHEN $8::varchar(32) = 'archived' THEN $11::timestamptz
                                   WHEN $8::varchar(32) IS NOT NULL THEN NULL ELSE archived_at END,
                deleted_at = CASE WHEN $8::varchar(32) = 'deleted' THEN $11::timestamptz
                                  WHEN $8::varchar(32) IS NOT NULL THEN NULL ELSE deleted_at END,
                updated_at = $11
          WHERE id = $1 AND space_id = $2 AND object_type = 'note'
          RETURNING id
       )
       UPDATE notes
          SET status_before_trash = CASE WHEN $8::varchar(32) = 'deleted' AND status <> 'deleted' THEN status
                                      WHEN $8::varchar(32) <> 'deleted' THEN NULL ELSE status_before_trash END,
              status = COALESCE($8::varchar(32), status),
              content_format = COALESCE($4, content_format),
              display_mode = CASE WHEN $5::boolean THEN $12::varchar ELSE display_mode END
        WHERE object_id = $1 AND space_id = $2 AND EXISTS (SELECT 1 FROM obj)`,
      [
        noteId,
        identity.spaceId,
        title,
        optionalString(body.content_format),
        Object.hasOwn(body, "display_mode"),
        Object.hasOwn(body, "excerpt"),
        optionalString(body.excerpt),
        status,
        Object.hasOwn(body, "primary_project_id"),
        optionalString(body.primary_project_id),
        now,
        optionalString(body.display_mode),
      ],
    );
    if (title) await nameFolderAfterHome(scope.db, identity, noteId, title);
    // Moving a note out of the Project its role is scoped to drops the role:
    // a note cannot hold a baseline slot in a Project it no longer belongs to,
    // and leaving the pair behind would let the slot resolve to a note the
    // Project can no longer see. Runs before the assignment below so a move
    // and an assignment in one request end on the new Project.
    if (Object.hasOwn(body, "primary_project_id")) {
      await scope.db.query(
        `UPDATE notes n SET project_role = NULL, role_project_id = NULL
           FROM space_objects so
          WHERE n.object_id = $1 AND n.space_id = $2 AND so.id = n.object_id AND so.space_id = n.space_id
            AND n.project_role IS NOT NULL AND n.role_project_id IS DISTINCT FROM so.primary_project_id`,
        [noteId, identity.spaceId],
      );
    }
    // A marginalia note that is archived, deleted, or moved to another Project
    // is no longer what the capture path resolves, so it must stop occupying
    // the one-per-member slot. Leaving the binding behind would make the next
    // capture insert a second row for the same slot and fail the unique index,
    // which no later action could recover from.
    await scope.db.query(
      `UPDATE notes n
          SET marginalia_project_id = NULL,
              marginalia_owner_user_id = NULL,
              marginalia_target_object_id = NULL
         FROM space_objects so
        WHERE n.object_id = $1 AND n.space_id = $2
          AND so.id = n.object_id AND so.space_id = n.space_id
          AND n.marginalia_owner_user_id IS NOT NULL
          AND (n.status <> 'active'
               OR so.deleted_at IS NOT NULL
               OR n.marginalia_project_id IS DISTINCT FROM so.primary_project_id)`,
      [noteId, identity.spaceId],
    );
    // Runs after the root update above, so assigning a role in the same
    // request that moves a note into a Project scopes the role to the new
    // Project rather than the old one.
    if (Object.hasOwn(body, "project_role")) {
      await scope.setProjectRole({
        spaceId: identity.spaceId,
        noteId,
        actor: { userId: identity.userId },
        role: optionalString(body.project_role) ?? null,
        at: now,
      });
    }
    // Content changes go through the versioned writer. Every save produces
    // a note_revisions row and an incrementing version.
    if (Object.hasOwn(body, "content_json")) {
      const plainText = Object.hasOwn(body, "plain_text") ? optionalString(body.plain_text) ?? "" : undefined;
      const result = await scope.write({
        spaceId: identity.spaceId,
        noteId,
        expectVersion: Object.hasOwn(body, "expect_version") ? numberValue(body.expect_version) ?? null : null,
        schemaVersion: numberValue(body.content_schema_version),
        editorInput: true,
        content: { kind: "doc", doc: body.content_json === null ? { type: "doc" } : optionalObject(body.content_json) ?? invalidNoteBody(), plainText },
        source: "user_edit",
        userId: identity.userId,
      });
      if (result.outcome === "version_conflict") {
        throw new NoteObjectError(409, "Note changed since it was loaded; reload and retry", { current_version: result.currentVersion });
      }
      stored = result.note;
    }
    if (collectionId) {
      const file = restoring ? addNotePlacement : moveNoteToCollection;
      await file(scope.db, identity.spaceId, noteId, collectionId, { userId: identity.userId });
    }
    // Rebinding the Project (an explicit `primary_project_id`) or filing the
    // note elsewhere must leave it with an entry in the Project that owns it.
    // Bringing a Project note back from the trash must too: its folders can
    // be deleted under it (the invariant does not hold a deleted note), so
    // that restore is refused, with the move-or-delete actions, until it
    // names a folder (`collection_id`). A note outside every Project may be
    // unfiled, so restoring one never needs a folder.
    if (Object.hasOwn(body, "primary_project_id") || collectionId) {
      await assertNoteEntryInvariant(
        scope.db, identity.spaceId, await lockNotesForPlacementChange(scope.db, identity.spaceId, [noteId]),
      );
    } else if (status && status !== "deleted") {
      const locked = await lockNotesForPlacementChange(scope.db, identity.spaceId, [noteId]);
      await assertNoteEntryInvariant(scope.db, identity.spaceId, locked.filter((note) => note.primary_project_id));
    }
    // Metadata-only edits (a rename, an archive) still change what retrieval
    // should return, so the scope is told even when no content write happened.
    await scope.touch(identity.spaceId, noteId, identity.userId);
    return stored;
  }

  /**
   * Place a note in a further folder without taking it out of the ones it is
   * already in. A distinct action from moving it, because a drag that
   * silently widened where a note lives would be a different decision than the
   * one the user made.
   */
  async addNotePlacement(
    identity: SpaceUserIdentity,
    noteId: string,
    collectionId: string,
    /** Confirms the cross-Project case; see `bindNoteToPlacementProject`. */
    shareWithProject = false,
  ): Promise<Record<string, unknown>> {
    if (!(await this.getNoteHead(identity, noteId))) throw new HttpError(404, "Note not found");
    // Placing a note is a write to it — `bindNoteToPlacementProject` can rewrite
    // its `primary_project_id` — so it takes the same check as any other. 403,
    // not 404: this path has just returned the note to them.
    await assertWritableSpaceObject(this.db, identity, noteId, "Note is not writable", 403);
    await withQueryableTransaction(this.db, (tx) =>
      addNotePlacement(tx, identity.spaceId, noteId, collectionId, { userId: identity.userId }, shareWithProject));
    return (await this.getNote(identity, noteId))!;
  }

  /**
   * The contextless half of a jot: append to the Project's `inbox` note.
   *
   * The inbox is a fifth `project_role`, so it survives a rename and a move
   * between folders the way the research baseline's four do. It is created on
   * first use rather than seeded with the Project, because a Project that never
   * captures anything should not carry an empty note — and because the notes
   * folder itself is created lazily for the same reason.
   */
  private async jotToProjectInbox(
    identity: SpaceUserIdentity,
    body: Record<string, unknown>,
    /** A function composes the text inside the write transaction, after the Project lock (Project Reading lines). */
    compose: string | ((db: Queryable) => Promise<string>),
  ): Promise<Record<string, unknown>> {
    const projectId = requiredString(body.project_id, "project_id");
    await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    const noteId = await withNoteWrites(this.db, async (scope) => {
      // Two first captures for one Project both find no inbox and both create
      // one; assigning the role then displaces the other's. Serialize on the
      // Project, as the object-targeted jot does on its target.
      await scope.db.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`note-jot-inbox:${identity.spaceId}:${projectId}`],
      );
      const text = typeof compose === "string" ? compose : await compose(scope.db);
      const existing = await scope.db.query<{ object_id: string }>(
        `SELECT n.object_id
           FROM notes n
           JOIN space_objects so ON so.id = n.object_id AND so.space_id = n.space_id
          WHERE n.space_id = $1 AND n.role_project_id = $2 AND n.project_role = 'inbox'
            AND n.status = 'active' AND so.deleted_at IS NULL
          LIMIT 1`,
        [identity.spaceId, projectId],
      );
      const inboxId = existing.rows[0]?.object_id;
      if (inboxId) {
        // The inbox is `space_shared` by construction, but a user can narrow any
        // note. Appending to one this caller cannot read would write their text
        // somewhere they can never see it, and the reply — which goes through
        // the gated read — would come back empty. Refuse instead. Displacing the
        // role to start a second inbox would be worse: the index allows one per
        // Project, so it would take the note away from its owner.
        if (!(await new PgKnowledgeRepository(scope.db).getNoteHead(identity, inboxId))) {
          throw new NoteLinkRefusal(409, "This project's inbox note is not readable by you");
        }
        // Append, with no `expectVersion`: a capture adds a paragraph at the
        // end and cannot conflict with an edit elsewhere in the document.
        const result = await scope.write({
          spaceId: identity.spaceId,
          noteId: inboxId,
          content: { kind: "ops", ops: [{ op: "append", markdown: text }] },
          source: "user_edit",
          userId: identity.userId,
        });
        if (result.outcome !== "written") {
          throw new NoteLinkRefusal(409, "Note changed while appending; reload and retry", {
            current_version: result.currentVersion,
          });
        }
        return inboxId;
      }
      const collectionId = optionalString(body.collection_id)
        ?? await ensureProjectNotesFolder(scope.db, identity.spaceId, projectId);
      const created = await scope.create({
        spaceId: identity.spaceId,
        actor: { userId: identity.userId },
        title: NOTE_PROJECT_ROLE_DEFAULT_TITLES.inbox,
        doc: markdownToPm(text),
        contentFormat: "prosemirror_json",
        plainText: text,
        primaryProjectId: projectId,
        collectionId,
        projectRole: "inbox",
      });
      return created.id;
    });
    return (await this.getNote(identity, noteId))!;
  }

  /**
   * The Projects this note is shared into, beyond the one that owns it.
   * Read through the same gate as the note itself: a caller who cannot see the
   * note cannot enumerate who else can.
   */
  async listNoteProjectShares(
    identity: SpaceUserIdentity,
    noteId: string,
  ): Promise<Array<Record<string, unknown>>> {
    if (!(await this.getNoteHead(identity, noteId))) throw new HttpError(404, "Note not found");
    const shares = await listSpaceObjectProjectShares(this.db, identity.spaceId, noteId);
    if (shares.length === 0) return [];
    const readableProjectIds = await accessibleProjectIds(
      this.db,
      identity.spaceId,
      identity.userId,
      shares.map((share) => share.project_id),
    );
    const visibleShares = shares.filter((share) => readableProjectIds.has(share.project_id));
    if (visibleShares.length === 0) return [];
    const names = await this.db.query<{ id: string; name: string }>(
      `SELECT id, name FROM projects WHERE space_id = $1 AND id = ANY($2::varchar[])`,
      [identity.spaceId, visibleShares.map((share) => share.project_id)],
    );
    const nameById = new Map(names.rows.map((row) => [row.id, row.name]));
    return visibleShares.map((share) => ({
      project_id: share.project_id,
      project_name: nameById.get(share.project_id) ?? null,
      shared_by_user_id: share.shared_by_user_id,
      created_at: dateIso(share.created_at),
    }));
  }

  /**
   * Withdraws a share. Takes the note's placements inside that Project with it —
   * see the share module for why leaving them is worse than removing them.
   */
  async revokeNoteProjectShare(
    identity: SpaceUserIdentity,
    noteId: string,
    projectId: string,
  ): Promise<Record<string, unknown>> {
    const note = await this.getNoteHead(identity, noteId);
    if (!note) throw new HttpError(404, "Note not found");
    await assertWritableSpaceObject(this.db, identity, noteId, "Note is not writable", 403);
    await withQueryableTransaction(this.db, (tx) => revokeSpaceObjectProjectShare(tx, {
      spaceId: identity.spaceId,
      objectId: noteId,
      projectId,
      ownerProjectId: note.primary_project_id,
      userId: identity.userId,
    }));
    return (await this.getNote(identity, noteId))!;
  }

  /** Take a note out of one folder. Refused on the last one — see the writer. */
  async removeNotePlacement(
    identity: SpaceUserIdentity,
    noteId: string,
    collectionId: string,
  ): Promise<Record<string, unknown>> {
    if (!(await this.getNoteHead(identity, noteId))) throw new HttpError(404, "Note not found");
    await assertWritableSpaceObject(this.db, identity, noteId, "Note is not writable", 403);
    // In a transaction: the last-placement refusal reads the placement rows
    // `FOR UPDATE` and then deletes one, and the two have to see the same set.
    await withQueryableTransaction(this.db, (tx) =>
      removeNotePlacement(tx, identity.spaceId, noteId, collectionId, { userId: identity.userId }));
    return (await this.getNote(identity, noteId))!;
  }

  /**
   * A Note's revisions, newest first. Each names the Run that wrote it
   * (`created_by_run_id`) only when the reader may read that Run's body, as a
   * Memory version does. `logRead: false` for a redisplay of revisions
   * already read: the detail read is not logged again (B11).
   */
  async listNoteRevisions(
    identity: SpaceUserIdentity, noteId: string, limit?: number, options: { logRead?: boolean; version?: number } = {},
  ): Promise<Array<Record<string, unknown>>> {
    const note = await this.getNoteHead(identity, noteId);
    // Every revision is a whole body, so a summary-level reader gets the
    // note's summary and not its history.
    if (!note || bodyWithheld(note.effective_access_level)) throw new HttpError(404, "Note not found");
    // Revisions release whole bodies just like the detail reader. Audit the
    // registered root before releasing any historical content (B11).
    if (options.logRead !== false) {
      await recordDetailRead(this.db,{spaceId:identity.spaceId,viewerUserId:identity.userId,resourceType:'space_object',resourceId:noteId});
    }
    const rows = await listNoteRevisionRows(this.db, { spaceId: identity.spaceId, noteId, limit, version: options.version });
    const runIds = [...new Set(rows.map(row => row.created_by_run_id).filter((id): id is string => typeof id === "string" && id !== ""))];
    const readableRuns = runIds.length ? new Set((await this.db.query<{ id: string }>(
      `SELECT r.id FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[]) AND ${runBodyReadableSql("r", "$3")}`,
      [identity.spaceId, runIds, identity.userId],
    )).rows.map(row => row.id)) : new Set<string>();
    return rows.map(row => typeof row.created_by_run_id === "string" && readableRuns.has(row.created_by_run_id) ? row : { ...row, created_by_run_id: null });
  }

  /** History/trash control admission: Project authority precedes the note lock.
   * These controls do not take folder locks or change placement. A caller that
   * holds more, such as a file, locked the Project first and says which: for a
   * Note that is in another one by now nothing is waited for. */
  async authorizeNoteControl(identity: SpaceUserIdentity, noteId: string, held?: { project_id: string | null }): Promise<void> {
    const before=await this.requireWritableNote(identity,noteId);
    if(held&&held.project_id!==before.primary_project_id)throw new NoteMutationConflict('Note Project changed during admission');
    if(before.primary_project_id)await assertProjectWriterForMutation(this.db,identity.spaceId,before.primary_project_id,identity.userId);
    await this.db.query("SELECT id FROM space_objects WHERE id=$1 AND space_id=$2 AND object_type='note' FOR UPDATE",[noteId,identity.spaceId]);
    const current=await this.requireWritableNote(identity,noteId);
    if(current.primary_project_id!==before.primary_project_id)throw new NoteMutationConflict('Note Project changed during admission');
  }

  /**
   * Control locks for a Note link create. Its writable endpoints are the Note
   * and, for an incoming link, the caller-supplied source object the link is
   * written on; the target of an outgoing link stays a read check. Note
   * controls' order over both: the writer authority of each endpoint's Project
   * (id order), then both roots (id order, FOR UPDATE), then each write check
   * again. An endpoint moved to another Project meanwhile is a conflict.
   */
  async authorizeNoteLinkControl(identity: SpaceUserIdentity, noteId: string, sourceId: string | null): Promise<void> {
    const ids = [...new Set([noteId, ...(sourceId ? [sourceId] : [])])].sort();
    const check = (id: string) => id === noteId
      ? this.requireWritableNote(identity, id)
      : assertWritableSpaceObject(this.db, identity, id, "Note link source not found");
    const projectsOf = async () => new Map((await this.db.query<{ id: string; primary_project_id: string | null }>(
      "SELECT id, primary_project_id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[])",
      [identity.spaceId, ids],
    )).rows.map((row) => [row.id, row.primary_project_id]));
    for (const id of ids) await check(id);
    const before = await projectsOf();
    for (const projectId of [...new Set([...before.values()].filter((id): id is string => !!id))].sort()) {
      await assertProjectWriterForMutation(this.db, identity.spaceId, projectId, identity.userId);
    }
    await this.db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR UPDATE", [identity.spaceId, ids]);
    const after = await projectsOf();
    if (ids.some((id) => after.get(id) !== before.get(id))) throw new NoteMutationConflict("Note link endpoint Project changed during admission");
    for (const id of ids) await check(id);
  }

  async rollbackNote(
    identity: SpaceUserIdentity,
    noteId: string,
    toVersion: number,
    expectVersion?: number | null,
  ): Promise<Record<string, unknown>> {
    await this.requireWritableNote(identity, noteId);
    await withNoteWrites(this.db, (scope) =>
      scope.rollback({ spaceId: identity.spaceId, noteId, toVersion, userId: identity.userId, expectVersion }));
    return (await this.getNote(identity, noteId))!;
  }

  async deleteNote(identity: SpaceUserIdentity, noteId: string) {
    return this.updateNote(identity, noteId, { status: "deleted" });
  }

  /**
   * "Jot a note" from an evidence or material card.
   *
   * One call from the card. Creating the note and the link separately leaves a
   * stranded note when the second call fails. Do not send the reader to the
   * Notes page to create a note, come back for the id, and link it.
   *
   * Appends to an existing note when given one, so jotting twice against the
   * same paper accumulates in one place rather than littering the tree. The
   * link is created once: a second jot against a target the note already links
   * to adds the text without a duplicate edge.
   *
   * **`target_id` is optional**. A thought that arrives while doing an
   * experiment or weighing a decision has no object to hang on, and the two
   * obvious answers are both wrong: always appending to one inbox buries ten
   * papers' annotations in a single note, and always creating a new note turns
   * the tree into fragments. So: *with* a context object, one note per object;
   * *without* one, append to the Project's `inbox` note, created on first use.
   * The inbox is found by its `project_role`, never by title. Do not resolve
   * it by title.
   */
  async captureReaderExcerpt(
    identity: SpaceUserIdentity, projectId: string, source: { item_id: string; artifact_id: string }, text: string,
  ): Promise<string> {
    return withNoteWrites(this.db, async scope => {
      const item = (await scope.db.query<{ connection_id: string | null; content: string | null }>(
        `SELECT i.connection_id, a.content FROM source_items i
           JOIN artifacts a ON a.space_id=i.space_id AND a.id=i.extracted_artifact_id
          WHERE i.space_id=$1 AND i.id=$2 AND a.id=$3 AND i.deleted_at IS NULL
            AND a.artifact_type='source_reader_document'
            AND a.metadata_json->>'reading_role' IS DISTINCT FROM 'analysis'
            AND a.metadata_json->>'extraction_method' IN ('structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1')
          FOR SHARE OF i`,
        [identity.spaceId, source.item_id, source.artifact_id],
      )).rows[0];
      if (!item) throw new HttpError(404, "Reader original not found");
      const access = await assertDocumentReadable(scope.db, identity, "source_item", source.item_id);
      if (access.projectId && access.projectId !== projectId) throw new HttpError(404, "Reader original not found");
      await assertArtifactReadable(scope.db, identity, source.artifact_id, "Reader original not found");
      if (!item.content || !readerOriginalContainsSelection(item.content, text)) {
        throw new NoteLinkRefusal(409, "The selection no longer matches the Reader original");
      }
      const href = `/spaces/${encodeURIComponent(identity.spaceId)}/library/items/${encodeURIComponent(source.item_id)}?projectId=${encodeURIComponent(projectId)}`;
      const created = await scope.create({
        spaceId: identity.spaceId,
        actor: { userId: identity.userId },
        title: "Reader excerpt",
        summary: "",
        visibility: "private",
        primaryProjectId: projectId,
        doc: { type: "doc", content: [{ type: "paragraph", content: [
          { type: "text", text },
          { type: "hardBreak" },
          { type: "text", text: "Source", marks: [{ type: "link", attrs: { href } }] },
        ] }] },
        contentFormat: "prosemirror_json",
      });
      await recordNoteSourceItemLineage(scope.db, {
        spaceId: identity.spaceId,
        noteId: created.id,
        pins: new Map([[source.item_id, item.connection_id ? [item.connection_id] : []]]),
        readerArtifactId: source.artifact_id,
      });
      const repo = new PgKnowledgeRepository(scope.db);
      if (!await repo.getNoteHead(identity, created.id)) throw new HttpError(404, "Reader original not found");
      return created.id;
    });
  }

  /** Appends person-chosen Project Reading lines to the Project inbox; `compose` re-checks them in the write. */
  async jotProjectReadingMaterials(identity: SpaceUserIdentity, projectId: string, compose: (db: Queryable) => Promise<string>): Promise<Record<string, unknown>> {
    return this.jotToProjectInbox(identity, { project_id: projectId }, compose);
  }

  async jotNoteForObject(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const targetId = optionalString(body.target_id);
    const text = requiredString(body.text, "text");
    if (!targetId) return this.jotToProjectInbox(identity, body, text);
    const noteId = optionalString(body.note_id);
    const projectId = optionalString(body.project_id);
    const collectionId = optionalString(body.collection_id);
    const linkType = optionalString(body.link_type) ?? "references";
    // Resolved before anything is written: a target the caller cannot see must
    // not leave a new note behind as evidence that it exists.
    const target = await this.requireVisibleSpaceObject(identity, targetId, "Link target not found");

    const jottedNoteId = await withNoteWrites(this.db, async (scope) => {
      const scoped = new PgKnowledgeRepository(scope.db);
      await scope.db.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [`note-jot:${identity.spaceId}:${projectId ?? "unbound"}:${targetId}`],
      );
      let jottedId: string;
      // `null` owner: a jot from an evidence card is team material, so every
      // member's private marginalia note on the same object is excluded.
      const existingNoteId = noteId ?? await scoped.noteForJotTarget(identity, targetId, projectId, null);
      if (existingNoteId) {
        await scoped.requireWritableNote(identity, existingNoteId);
        // Append rather than replace, and with no `expectVersion`: a jot adds a
        // paragraph at the end, so it cannot conflict with an edit elsewhere in
        // the document the way a whole-document save would.
        const result = await scope.write({
          spaceId: identity.spaceId,
          noteId: existingNoteId,
          content: { kind: "ops", ops: [{ op: "append", markdown: text }] },
          source: "user_edit",
          userId: identity.userId,
        });
        if (result.outcome !== "written") {
          throw new NoteLinkRefusal(409, "Note changed while appending; reload and retry", { current_version: result.currentVersion });
        }
        jottedId = existingNoteId;
      } else {
        const created = await scope.create({
          spaceId: identity.spaceId,
          actor: { userId: identity.userId },
          // The target's own title is the most useful default, and the user can
          // rename it.
          title: `Note on ${target.title}`,
          doc: markdownToPm(text),
          contentFormat: "prosemirror_json",
          plainText: text,
          primaryProjectId: projectId,
          collectionId,
        });
        jottedId = created.id;
      }

      const existingLink = await scope.db.query<{ id: string }>(
        `SELECT id FROM note_links
          WHERE space_id = $1 AND from_object_id = $2 AND to_object_id = $3 AND link_type = $4`,
        [identity.spaceId, jottedId, targetId, linkType],
      );
      if (!existingLink.rows[0]) {
        await scoped.createNoteLink(identity, jottedId, {
          target_type: target.object_type,
          target_id: targetId,
          link_type: linkType,
        });
      }
      return jottedId;
    });
    return (await this.getNote(identity, jottedNoteId))!;
  }

  /**
   * The note half of a marginalia capture (ADR 0013 decision 3a).
   *
   * Lives beside the shared jot rather than inside it: a jot from an evidence
   * card is team material by intent, while marginalia is one member's private
   * margin note, and collapsing them would mean one of the two silently gets
   * the other's visibility.
   */
  appendMarginalia(
    identity: SpaceUserIdentity,
    input: MarginaliaInput,
  ): Promise<MarginaliaProjection> {
    return appendMarginalia(this.db, identity, input, {
      requireVisibleSpaceObject: (db, id, objectId, message) =>
        new PgKnowledgeRepository(db).requireVisibleSpaceObject(id, objectId, message),
      createNoteLink: (db, id, noteId, body) => new PgKnowledgeRepository(db).createNoteLink(id, noteId, body),
      noteForJotTarget: (db, id, targetId, projectId, ownerUserId) =>
        new PgKnowledgeRepository(db).noteForJotTarget(id, targetId, projectId, ownerUserId),
    });
  }

  // The purge is a hard DELETE, so it honors the retention window it reports:
  // a note deleted a minute ago is still recoverable by un-deleting it, and
  // only notes past the window are actually destroyed.
  //
  // Scoped to notes this person could have deleted themselves. Do not purge
  // Space-wide. Any member could empty every other member's private
  // wastebasket, irreversibly, through one route with no object named in
  // the request.
  async purgeDeletedNotes(identity: SpaceUserIdentity): Promise<Record<string, unknown>> {
    const candidates = await this.db.query<{ id: string }>(
      `SELECT id
         FROM space_objects
        WHERE space_id = $1 AND object_type = 'note' AND deleted_at IS NOT NULL
          AND deleted_at < now() - ($2 || ' days')::interval
          -- A candidate filter, not the rule: the write check below still
          -- decides each survivor. It is here so a Space with a large
          -- wastebasket does not make this route cost one round trip per note
          -- another member deleted, until it can no longer finish at all.
          AND (visibility = 'space_shared' OR owner_user_id = $3)
          -- The Project half of the same rule. A batch of refusals is not
          -- "the next call takes the rest": the refused notes stay, fill the
          -- next batch too, and the caller's own notes never come up.
          AND (primary_project_id IS NULL OR EXISTS (
            SELECT 1
              FROM projects project
             WHERE project.id = space_objects.primary_project_id
               AND project.space_id = space_objects.space_id
               AND project.deleted_at IS NULL
               AND (
                 project.owner_user_id = $3
                 OR EXISTS (
                   SELECT 1 FROM space_memberships membership
                    WHERE membership.space_id = space_objects.space_id
                      AND membership.user_id = $3
                      AND membership.status = 'active'
                      AND membership.role IN ('owner', 'admin')
                 )
                 OR EXISTS (
                   SELECT 1 FROM project_members project_member
                    WHERE project_member.space_id = space_objects.space_id
                      AND project_member.project_id = project.id
                      AND project_member.user_id = $3
                      AND project_member.status = 'active'
                      AND project_member.role IN ('owner', 'member')
                 )
               )
          ))
        ORDER BY deleted_at ASC
        LIMIT ${NOTE_PURGE_BATCH}`,
      [identity.spaceId, String(NOTE_PURGE_RETENTION_DAYS), identity.userId],
    );
    // Each candidate is judged by the one note write rule rather than by a SQL
    // paraphrase of half of it.
    const purgeable: string[] = [];
    for (const row of candidates.rows) {
      try {
        await assertWritableSpaceObject(this.db, identity, row.id, "Note not found");
        purgeable.push(row.id);
      } catch (error) {
        // Only a refusal skips a note. A pool or query failure reported as
        // `{ deleted: 0 }` would read as "nothing to purge".
        if (!(error instanceof HttpError)) throw error;
      }
    }
    if (purgeable.length === 0) return { deleted: 0, retention_days: NOTE_PURGE_RETENTION_DAYS, project_ids: [] };
    const purged = await withQueryableTransaction(this.db, async (tx) => {
      // The check above ran unlocked. The Note controls' order holds here: the
      // writer authority of every Project the batch touches (id order, FOR
      // SHARE — a membership or role change waits or goes first), then the Note
      // roots (id order, FOR UPDATE — a visibility, owner or Project change, or
      // a restore, waits or goes first). Each Note is then judged again by the
      // one write rule and the retention predicate under those locks; a Note
      // moved to a Project not locked here stays.
      const scoped = new Map((await tx.query<{ id: string; primary_project_id: string | null }>(
        `SELECT id, primary_project_id FROM space_objects WHERE space_id = $1 AND id = ANY($2::varchar[])`,
        [identity.spaceId, purgeable],
      )).rows.map((row) => [row.id, row.primary_project_id]));
      const writable = new Set<string>();
      for (const projectId of [...new Set([...scoped.values()].filter((id): id is string => !!id))].sort()) {
        if (await canWriteProject(tx, identity.spaceId, projectId, identity.userId, { lockAuthority: true })) writable.add(projectId);
      }
      const doomed = await tx.query<{ id: string; primary_project_id: string | null }>(
        `SELECT id, primary_project_id FROM space_objects
          WHERE space_id = $1 AND id = ANY($2::varchar[])
            AND deleted_at IS NOT NULL
            AND deleted_at < now() - ($3 || ' days')::interval
          ORDER BY id
          FOR UPDATE`,
        [identity.spaceId, purgeable, String(NOTE_PURGE_RETENTION_DAYS)],
      );
      const ids: string[] = [];
      const projects = new Set<string>();
      for (const row of doomed.rows) {
        if (row.primary_project_id !== scoped.get(row.id)) continue;
        if (row.primary_project_id && !writable.has(row.primary_project_id)) continue;
        try {
          await assertWritableSpaceObject(tx, identity, row.id, "Note not found");
        } catch (error) {
          if (!(error instanceof HttpError)) throw error;
          continue;
        }
        ids.push(row.id);
        if (row.primary_project_id) projects.add(row.primary_project_id);
      }
      if (ids.length === 0) return { deleted: 0, projectIds: [] as string[] };
      await recyclePurgedNoteFiles(tx, identity, ids);
      // Relations reference space_objects without ON DELETE, so one edge to a
      // purged note (a Thread's `references`, say) would fail the whole batch,
      // and every later purge with it. An edge to the note goes with the note;
      // an edge between two surviving objects only loses its provenance pointer.
      await tx.query(
        `DELETE FROM object_relations
          WHERE space_id = $1 AND (from_object_id = ANY($2::varchar[]) OR to_object_id = ANY($2::varchar[]))`,
        [identity.spaceId, ids],
      );
      await tx.query(
        `UPDATE object_relations SET source_object_id = NULL, updated_at = now()
          WHERE space_id = $1 AND source_object_id = ANY($2::varchar[])`,
        [identity.spaceId, ids],
      );
      const result = await tx.query<{ id: string }>(
        `DELETE FROM space_objects WHERE space_id = $1 AND id = ANY($2::varchar[]) RETURNING id`,
        [identity.spaceId, ids],
      );
      return { deleted: result.rowCount ?? result.rows.length, projectIds: [...projects].sort() };
    });
    return {
      deleted: purged.deleted,
      retention_days: NOTE_PURGE_RETENTION_DAYS,
      // The batch's authorization scope, so its receipt is released only while
      // the caller still writes every Project it deleted from.
      project_ids: purged.projectIds,
    };
  }

  /**
   * The notes linking to a non-note object.
   *
   * {@link noteLinks} cannot answer this: it is note-keyed on both sides, so
   * `backlinks` there means "notes linking to *this note*". An evidence card
   * asking which notes cite it needs a target that can be anything. This is
   * that read.
   */
  async notesLinkingToObject(identity: SpaceUserIdentity, objectId: string): Promise<Record<string, unknown>[]> {
    await this.requireVisibleSpaceObject(identity, objectId, "Object not found");
    const rows = await this.db.query<NoteLinkRow>(
      `SELECT nl.id, nl.space_id,
              nl.from_object_id, from_so.object_type AS from_object_type,
              nl.to_object_id, to_so.object_type AS to_object_type,
              from_so.title AS from_title, to_so.title AS to_title,
              nl.link_type AS link_type, nl.status, nl.confidence,
              nl.metadata_json, nl.created_by_user_id,
              nl.created_at, nl.updated_at
         FROM note_links nl
         JOIN space_objects from_so
           ON from_so.id = nl.from_object_id AND from_so.space_id = nl.space_id AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = nl.to_object_id AND to_so.space_id = nl.space_id AND to_so.deleted_at IS NULL
        WHERE nl.space_id = $1 AND nl.status = 'active'
          AND nl.to_object_id = $3 AND from_so.object_type = 'note'
          AND ${this.readableSpaceObjectClause("from_so")}
          AND ${this.readableSpaceObjectClause("to_so")}
        ORDER BY nl.created_at DESC, nl.id DESC`,
      [identity.spaceId, identity.userId, objectId],
    );
    return (await this.lineageReadableLinks(identity, rows.rows)).map(noteLinkAsEntityLinkOut);
  }

  /** Called inside one read snapshot so ACL, lineage and revision agree. */
  async readNoteBlockReference(
    identity: SpaceUserIdentity,
    pointer: NoteBlockReference,
    { validator, logRead = true }: { validator?: string; logRead?: boolean } = {},
  ):
    Promise<{ etag: string; body: NoteBlockReferenceRead | null }> {
    const unavailable = () => new HttpError(404, "Note block unavailable");
    const note = await this.getNoteRow(identity, pointer.noteId);
    if (note?.effective_access_level !== "full" || note.status !== "active" || note.deleted_at || note.archived_at) throw unavailable();

    const doc = pointer.version === null ? note.content_json : (await this.db.query<{ content_json: unknown }>(
      `SELECT content_json FROM note_revisions WHERE space_id=$1 AND note_id=$2 AND version=$3`,
      [identity.spaceId, pointer.noteId, pointer.version],
    )).rows[0]?.content_json;
    const block = referencedBlock(doc, pointer.sourceBlockId);
    if (!block) throw unavailable();

    const body: NoteBlockReferenceRead = {
      version: pointer.version ?? (numberValue(note.version) ?? 1),
      content_json: { type: "doc", content: [block] },
    };
    const etag = '"' + createHash("sha256").update(JSON.stringify([
      identity.spaceId, identity.userId, note.owner_user_id, pointer, body,
    ])).digest("hex") + '"';
    // The validator can only elide an unchanged body, never the current access check.
    if (validator === etag) return { etag, body: null };

    if (logRead) await recordDetailRead(this.db, {
      spaceId: identity.spaceId,
      viewerUserId: identity.userId,
      resourceType: "space_object",
      resourceId: pointer.noteId,
    });
    return { etag, body };
  }

  /** {@link noteBlockBacklinks} in one read-only snapshot: the target's gate, the lineage preflight and the blocks. */
  async readNoteBlockBacklinks(identity: SpaceUserIdentity, noteId: string, frontendOrigin?: string) {
    return this.inReadSnapshot(repository => repository.noteBlockBacklinks(identity, noteId, frontendOrigin));
  }

  async noteBlockBacklinks(identity: SpaceUserIdentity, noteId: string, frontendOrigin?: string) {
    const target = await this.getNoteHead(identity, noteId);
    if (target?.effective_access_level !== "full") throw new HttpError(404, "Note not found");
    return this.findNoteTargetBacklinks(identity, noteId, frontendOrigin);
  }

  private findNoteTargetBacklinks(identity: SpaceUserIdentity, noteId: string, frontendOrigin?: string) {
    const note = escapeBacklinkRegex(encodeURIComponent(noteId));
    return findNoteBlockBacklinks(this.db, identity,
      { id: noteId, note: true, path: `(knowledge|projects/[^/?#]+)/notes/${note}([?#].*)?` }, frontendOrigin);
  }

  private async readableCitationTasks(identity: SpaceUserIdentity, ids: string[]) {
    if (!ids.length) return [];
    return (await this.db.query<{ id: string; project_id: string | null; title: string }>(
      `SELECT t.id, t.project_id, t.title FROM tasks t
        WHERE t.space_id=$1 AND t.id=ANY($2::varchar[]) AND t.deleted_at IS NULL
          AND ${contentFullReadSql("task", "t", "$3")}`,
      [identity.spaceId, ids, identity.userId],
    )).rows;
  }

  async taskBlockBacklinks(identity: SpaceUserIdentity, taskId: string, frontendOrigin?: string) {
    const [task] = await this.readableCitationTasks(identity, [taskId]);
    if (!task) throw new HttpError(404, "Task not found");
    const project = task.project_id && escapeBacklinkRegex(encodeURIComponent(task.project_id));
    const id = escapeBacklinkRegex(encodeURIComponent(taskId));
    return findNoteBlockBacklinks(this.db, identity,
      { id: taskId, path: `${project ? `(projects/${project}/)?` : ""}tasks/${id}([?#].*)?` }, frontendOrigin);
  }

  async projectFileBlockBacklinks(
    identity: SpaceUserIdentity, projectId: string, folderId: string, filePath: string, frontendOrigin?: string,
  ) {
    const project = escapeBacklinkRegex(encodeURIComponent(projectId));
    const folder = escapeBacklinkRegex(new URLSearchParams({ folder: folderId }).toString());
    const path = escapeBacklinkRegex(new URLSearchParams({ path: filePath }).toString());
    // Other query parameters are allowed, but the first folder/path values
    // must be the values the Project Files page actually uses.
    const other = "((?!(folder|path)(=|&|#|$))[^&#]+&)*";
    const search = `${other}(${folder}&${other}${path}|${path}&${other}${folder})`;
    return findNoteBlockBacklinks(this.db, identity,
      { id: folderId, path: `projects/${project}/files\\?${search}([&#].*)?` }, frontendOrigin);
  }

  async artifactBlockBacklinks(identity: SpaceUserIdentity, artifactId: string, frontendOrigin?: string) {
    await assertArtifactReadable(this.db, identity, artifactId, "File not found", null);
    const id = escapeBacklinkRegex(encodeURIComponent(artifactId));
    return findNoteBlockBacklinks(this.db, identity, { id: artifactId, path: `artifacts/${id}([?#].*)?` }, frontendOrigin);
  }

  private async readableCitationConversations(identity: SpaceUserIdentity, ids: string[]) {
    if (!ids.length) return [];
    return (await this.db.query<{ id: string; project_id: string; room_id: string; title: string | null }>(
      `SELECT s.id, s.project_id, s.room_id, s.title FROM sessions s
        WHERE s.space_id=$1 AND s.id=ANY($2::varchar[]) AND s.status='active'
          AND ${roomSessionReadAccessSql("s.space_id", "s.room_id", "s.id", "$3")}`,
      [identity.spaceId, ids, identity.userId],
    )).rows;
  }

  async conversationBlockBacklinks(identity: SpaceUserIdentity, sessionId: string, frontendOrigin?: string) {
    const [session] = await this.readableCitationConversations(identity, [sessionId]);
    if (!session) throw new HttpError(404, "Conversation not found");
    return findNoteBlockBacklinks(this.db, identity,
      { id: sessionId, path: roomCitationPattern(session.project_id, session.room_id, sessionId) }, frontendOrigin);
  }

  async objectBlockBacklinks(identity: SpaceUserIdentity, objectId: string, frontendOrigin?: string) {
    const target = await this.requireVisibleSpaceObject(identity, objectId, "Object not found");
    if (await contentRowDecision(this.db, identity, "space_object", objectId) !== "full") {
      throw new HttpError(404, "Object not found");
    }
    const id = escapeBacklinkRegex(encodeURIComponent(objectId));
    switch (target.object_type) {
      case "knowledge_item":
        return findNoteBlockBacklinks(this.db, identity, { id: objectId, path: `knowledge/wiki/${id}([?#].*)?` }, frontendOrigin);
      case "inquiry_thread":
        if (target.primary_project_id) return findNoteBlockBacklinks(this.db, identity,
          { id: objectId, path: inquiryCitationPattern(target.primary_project_id, objectId) }, frontendOrigin);
        break;
    }
    throw new HttpError(404, "Object not found");
  }

  async sourceItemBlockBacklinks(identity: SpaceUserIdentity, itemId: string, frontendOrigin?: string) {
    await assertDocumentReadable(this.db, identity, "source_item", itemId);
    const item = escapeBacklinkRegex(encodeURIComponent(itemId));
    return findNoteBlockBacklinks(this.db, identity,
      { id: itemId, path: `library/items/${item}(\\?projectId=[^?&#/]+)?` }, frontendOrigin);
  }

  /** One read snapshot for root, both directions, and every endpoint policy check. */
  async noteRelationGraph(identity: SpaceUserIdentity, noteId: string, frontendOrigin?: string) {
    const note = await this.getNoteRow(identity, noteId);
    if (note?.effective_access_level !== "full" || note.status !== "active" || note.deleted_at) {
      throw new HttpError(404, "Note not found");
    }
    const relations: { node: GraphProjectionNode; incoming: boolean; kind: string }[] = [];
    const notePath = (id: string) => `/knowledge/notes/${encodeURIComponent(id)}`;
    const incomingBlocks = await this.findNoteTargetBacklinks(identity, noteId, frontendOrigin);
    for (const block of incomingBlocks) {
      relations.push({
        node: {
          id: JSON.stringify(["block", block.note_id, block.block_id]),
          kind: "note", label: block.title, subtitle: block.excerpt,
          metadata: { path: `${notePath(block.note_id)}#note-block-${encodeURIComponent(block.block_id)}` },
        },
        incoming: true, kind: "references",
      });
    }

    const citations = noteCitationPaths(note.content_json, identity.spaceId, frontendOrigin);
    const outgoingLinks = await this.readNoteLinks(identity, noteId, false);
    const incomingLinks = await this.readNoteLinks(identity, noteId, true);
    const objectIds = new Set([...outgoingLinks.map(link => link.to_object_id), ...incomingLinks.map(link => link.from_object_id)]);
    const idsFor = (kind: string) => [...new Set(citations.filter(citation => citation.kind === kind).map(citation => citation.id))];
    for (const kind of ["note", "knowledge_item", "inquiry_thread"]) {
      for (const id of idsFor(kind)) objectIds.add(id);
    }
    objectIds.delete(noteId);
    const objects = await this.readableGraphObjects(identity, [...objectIds]);
    const tasks = new Map((await this.readableCitationTasks(identity, idsFor("task"))).map(row => [row.id, row]));
    const sessions = new Map((await this.readableCitationConversations(identity, idsFor("conversation"))).map(row => [row.id, row]));
    const items = new Map((await readableSourceItemsForDocument(this.db, identity, idsFor("source_item"))).map(row => [row.id, row]));
    const artifacts = await readableArtifactCitationTitles(this.db, identity, idsFor("artifact"));

    const outgoingReferences = new Set<string>();
    for (const { kind, id, path, rawPath, url, project } of citations) {
      if (outgoingReferences.size > NOTE_RELATION_LIMIT) break;
      let node: GraphProjectionNode | undefined;
      if (kind === "conversation") {
        const session = sessions.get(id);
        if (session && matchesCitationPath(rawPath, roomCitationPattern(session.project_id, session.room_id, id))) {
          const search = new URLSearchParams({ room: session.room_id, conversation: id });
          node = { id: JSON.stringify([kind, id]), kind, label: session.title ?? id, metadata: { path: `${path}?${search}` } };
        }
      } else if (kind === "task") {
        const task = tasks.get(id);
        if (task && (!project || project === encodeURIComponent(task.project_id ?? ""))) {
          node = { id: JSON.stringify([kind, id]), kind, label: task.title, metadata: { path } };
        }
      } else if (kind === "source_item") {
        const item = items.get(id);
        if (item && (!url.search || url.searchParams.get("projectId") === item.project_id)) {
          node = { id: JSON.stringify([kind, id]), kind, label: item.title, metadata: { path: path + url.search } };
        }
      } else if (kind === "artifact") {
        const label = await artifacts.get(id)?.();
        if (label !== undefined) node = { id: JSON.stringify([kind, id]), kind, label, metadata: { path } };
      } else {
        const endpoint = objects.get(id);
        if (!endpoint) continue;
        const { node: target, projectId } = endpoint;
        if (target.kind !== kind || !target.metadata?.path) continue;
        if (kind === "inquiry_thread" &&
            (!projectId || !matchesCitationPath(rawPath, inquiryCitationPattern(projectId, id)))) continue;
        node = kind === "note" && /^#note-(?:block|version)-/.test(url.hash) ? {
          ...target, id: JSON.stringify(["citation", id, url.hash]),
          metadata: { path: target.metadata.path + url.hash },
        } : target;
      }
      if (node) {
        outgoingReferences.add(node.id);
        relations.push({ node, incoming: false, kind: "references" });
      }
    }

    for (const [incoming, links] of [[false, outgoingLinks], [true, incomingLinks]] as const) {
      for (const link of links) {
        const target = objects.get(incoming ? link.from_object_id : link.to_object_id);
        if (target) relations.push({ node: target.node, incoming, kind: link.link_type });
      }
    }
    return noteRelationProjection({ id: noteId, kind: "note", label: note.title ?? "" }, relations);
  }

  private async readableGraphObjects(identity: SpaceUserIdentity, ids: string[]) {
    const nodes = new Map<string, { node: GraphProjectionNode; projectId: string | null }>();
    if (!ids.length) return nodes;
    const { rows } = await this.db.query<Pick<SpaceObjectRow, "id" | "object_type" | "title" | "primary_project_id">>(
      `SELECT so.id, so.object_type, so.title, so.primary_project_id
         FROM space_objects so
         LEFT JOIN notes n ON n.space_id=so.space_id AND n.object_id=so.id
        WHERE so.space_id=$1 AND so.id=ANY($2::varchar[]) AND so.deleted_at IS NULL
          AND (so.object_type IN ('knowledge_item', 'inquiry_thread', 'claim', 'source')
               OR (so.object_type='note' AND n.status='active'))
          AND ${contentFullReadSql("space_object", "so", "$3")}`,
      [identity.spaceId, ids, identity.userId],
    );
    const notes = await sourceLineageReadableTargets(this.db, identity.spaceId, "note",
      rows.filter(row => row.object_type === "note").map(row => row.id), { viewerUserId: identity.userId });
    for (const { id, object_type: kind, title, primary_project_id: projectId } of rows) {
      if (kind === "note" && !notes.has(id)) continue;
      if (kind === "inquiry_thread" && !projectId) continue;
      const encoded = encodeURIComponent(id);
      const path = kind === "note" ? `/knowledge/notes/${encoded}`
        : kind === "knowledge_item" ? `/knowledge/wiki/${encoded}`
          : kind === "inquiry_thread" && projectId ? `/projects/${encodeURIComponent(projectId)}/inquiry?thread=${encoded}`
            : undefined;
      nodes.set(id, { projectId, node: { id, kind, label: title ?? "", metadata: path ? { path } : undefined } });
    }
    return nodes;
  }

  async noteLinks(identity: SpaceUserIdentity, noteId: string, backlinks = false): Promise<Record<string, unknown>[]> {
    if (!(await this.getNoteHead(identity, noteId))) throw new HttpError(404, "Note not found");
    return (await this.readNoteLinks(identity, noteId, backlinks)).map(noteLinkAsEntityLinkOut);
  }

  private async readNoteLinks(identity: SpaceUserIdentity, noteId: string, backlinks: boolean) {
    const rows = await this.db.query<NoteLinkRow>(
      `SELECT nl.id, nl.space_id,
              nl.from_object_id, from_so.object_type AS from_object_type,
              nl.to_object_id, to_so.object_type AS to_object_type,
              from_so.title AS from_title, to_so.title AS to_title,
              nl.link_type AS link_type, nl.status, nl.confidence,
              nl.metadata_json, nl.created_by_user_id,
              nl.created_at, nl.updated_at
         FROM note_links nl
         JOIN space_objects from_so
           ON from_so.id = nl.from_object_id
          AND from_so.space_id = nl.space_id
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = nl.to_object_id
          AND to_so.space_id = nl.space_id
          AND to_so.deleted_at IS NULL
        WHERE nl.space_id = $1
          AND nl.status = 'active'
          AND ${backlinks ? "to_so.object_type = 'note' AND nl.to_object_id = $3" : "from_so.object_type = 'note' AND nl.from_object_id = $3"}
          AND ${["from_so", "to_so"].map(alias => `(${alias}.object_type <> 'note' OR (${contentAccessLevelSql({
            definition: contentResourceDefinition("space_object")!, alias, userExpr: "$2",
          })}) = 'full')`).join(" AND ")}
          AND ${this.readableSpaceObjectClause("from_so")}
          AND ${this.readableSpaceObjectClause("to_so")}
        ORDER BY nl.created_at DESC, nl.id DESC`,
      [identity.spaceId, identity.userId, noteId],
    );
    if (backlinks) {
      const properties = await this.db.query<NoteLinkRow>(
        `SELECT ('property:' || source.id || ':' || prop.key) AS id, source.space_id,
          source.id AS from_object_id, 'note' AS from_object_type, target.id AS to_object_id, 'note' AS to_object_type,
          source.title AS from_title, target.title AS to_title, 'references' AS link_type, 'active' AS status,
          NULL AS confidence, NULL AS metadata_json, NULL AS created_by_user_id,
          source.created_at, source.updated_at
         FROM space_objects target
         JOIN notes n ON n.space_id=target.space_id AND n.status<>'deleted'
         JOIN space_objects source ON source.id=n.object_id AND source.space_id=n.space_id
         CROSS JOIN LATERAL jsonb_each(n.property_values) AS prop(key,value)
         WHERE target.space_id=$1 AND target.id=$3 AND target.object_type='note'
           AND target.deleted_at IS NULL AND source.deleted_at IS NULL
           AND prop.value->'definition'->>'kind'='note' AND prop.value->>'value'=target.id
           AND ${contentFullReadSql("space_object", "source", "$2")}
           AND ${contentFullReadSql("space_object", "target", "$2")}
         ORDER BY source.updated_at DESC,source.id,prop.key LIMIT 100`,
        [identity.spaceId, identity.userId, noteId],
      );
      rows.rows.push(...properties.rows);
    }
    return this.lineageReadableLinks(identity, rows.rows);
  }

  /**
   * The links whose Note ends the reader may read through their Source lineage
   * too. A Note whose lineage is not readable is hidden here as in its detail
   * read and the graph (`getNoteRow`, `readableGraphObjects`): no title or link
   * of it shows.
   */
  private async lineageReadableLinks(identity: SpaceUserIdentity, rows: NoteLinkRow[]): Promise<NoteLinkRow[]> {
    const notes = [...new Set(rows.flatMap(row => [
      ...(row.from_object_type === "note" ? [row.from_object_id] : []), ...(row.to_object_type === "note" ? [row.to_object_id] : []),
    ]))];
    const readable = await sourceLineageReadableTargets(this.db, identity.spaceId, "note", notes, { viewerUserId: identity.userId });
    return rows.filter(row => (row.from_object_type !== "note" || readable.has(row.from_object_id))
      && (row.to_object_type !== "note" || readable.has(row.to_object_id)));
  }

  /**
   * A link's source object, checked for write rather than read.
   *
   * `assertWritableSpaceObject` decides; this only re-reads the row afterwards
   * so the caller can compare `object_type`, and answers the same "not found"
   * a read refusal would, so the check leaks nothing a reader did not have.
   */
  private async requireWritableLinkSource(identity: SpaceUserIdentity, objectId: string): Promise<SpaceObjectRow> {
    await assertWritableSpaceObject(this.db, identity, objectId, "Note link source not found");
    return this.requireVisibleSpaceObject(identity, objectId, "Note link source not found");
  }

  async createNoteLink(identity: SpaceUserIdentity, noteId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    await this.requireWritableNote(identity, noteId);
    const direction = optionalString(body.direction) ?? "outgoing";
    const targetType = requiredString(body.target_type, "target_type");
    const targetId = requiredString(body.target_id, "target_id");
    const sourceType = direction === "incoming" ? targetType : "note";
    const sourceId = direction === "incoming" ? targetId : noteId;
    const finalTargetType = direction === "incoming" ? "note" : targetType;
    const finalTargetId = direction === "incoming" ? noteId : targetId;
    // The link is written *on* its source object, so that one has to be
    // writable — not merely visible. With `direction: "incoming"` the source is
    // the caller-supplied `target_id`. Do not check it for visibility alone.
    // A reader holding a grant on someone else's note could attach an
    // outgoing link to it. The target stays a read check: being linked *to* is
    // not a change to the thing linked to.
    const sourceObject = sourceId === noteId
      ? await this.requireVisibleSpaceObject(identity, sourceId, "Note link source not found")
      : await this.requireWritableLinkSource(identity, sourceId);
    const targetObject = await this.requireVisibleSpaceObject(identity, finalTargetId, "Note link target not found");
    if (sourceObject.object_type !== sourceType || targetObject.object_type !== finalTargetType) {
      throw new HttpError(404, "Note link endpoint not found");
    }
    const linkType = optionalString(body.link_type) ?? "related_to";
    if (!hasDeclaration(linkType) || !NOTE_LINK_TYPES.has(linkType)) {
      throw new NoteLinkRefusal(422, "invalid link_type");
    }
    const now = new Date().toISOString();
    const result = await this.db.query<NoteLinkRow>(
      `INSERT INTO note_links (
         id, space_id, from_object_id, from_object_type, to_object_id, to_object_type,
         link_type, status, confidence, metadata_json, created_by_user_id,
         created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, 'active', $8, $9, $10,
         $11, $11
       )
       RETURNING id, space_id,
                 from_object_id, from_object_type,
                 to_object_id, to_object_type,
                 link_type AS link_type, status, confidence,
                 metadata_json, created_by_user_id,
                 created_at, updated_at`,
      [
        randomUUID(),
        identity.spaceId,
        sourceId,
        sourceType,
        finalTargetId,
        finalTargetType,
        linkType,
        confidence(body.confidence),
        JSON.stringify({ link_origin: "note_link_ui", canonical_graph: false }),
        identity.userId,
        now,
      ],
    );
    const row = noteLinkAsEntityLinkOut(result.rows[0]!);
    await this.reindexLinked(identity, ["note", noteId], [finalTargetType, finalTargetId]);
    return row;
  }

  async deleteNoteLink(identity: SpaceUserIdentity, noteId: string, linkId: string): Promise<void> {
    await this.requireWritableNote(identity, noteId);
    const links = await this.db.query<{
      from_object_type: string;
      from_object_id: string;
      to_object_type: string;
      to_object_id: string;
    }>(
      `SELECT from_so.object_type AS from_object_type, nl.from_object_id,
              to_so.object_type AS to_object_type, nl.to_object_id
         FROM note_links nl
         JOIN space_objects from_so ON from_so.id = nl.from_object_id AND from_so.space_id = nl.space_id
         JOIN space_objects to_so ON to_so.id = nl.to_object_id AND to_so.space_id = nl.space_id
        WHERE nl.id = $1 AND nl.space_id = $2
          AND ((from_so.object_type = 'note' AND nl.from_object_id = $3) OR (to_so.object_type = 'note' AND nl.to_object_id = $3))`,
      [linkId, identity.spaceId, noteId],
    );
    await this.db.query(
      `DELETE FROM note_links
        WHERE id = $1 AND space_id = $2
          AND EXISTS (
            SELECT 1 FROM space_objects from_so, space_objects to_so
             WHERE from_so.id = note_links.from_object_id
               AND from_so.space_id = note_links.space_id
               AND to_so.id = note_links.to_object_id
               AND to_so.space_id = note_links.space_id
               AND ((from_so.object_type = 'note' AND note_links.from_object_id = $3)
                 OR (to_so.object_type = 'note' AND note_links.to_object_id = $3))
          )`,
      [linkId, identity.spaceId, noteId],
    );
    await this.reindexLinked(identity, ...links.rows.flatMap(row => [
      [row.from_object_type, row.from_object_id], [row.to_object_type, row.to_object_id],
    ] as [string, string][]));
  }

  // Reindex is best-effort: the derived projection must never fail a canonical
  // CRUD write. On a pool the write already committed and a failure is only
  // logged. A repository built on a checked-out client (a jot, a marginalia
  // capture) runs inside its caller's transaction, which a caught database
  // error would still abort, so there `bestEffortStep` puts the refresh behind
  // a savepoint.
  private async safeReindex(identity: SpaceUserIdentity, ...objects: [RetrievalObjectType, string][]): Promise<void> {
    const failed = (error: unknown): void => {
      process.stderr.write(
        `[knowledge.retrieval] reindex failed after canonical write: ${String((error as Error)?.message ?? error)}\n`,
      );
    };
    let indexed: (ProjectedObject | null)[] = [];
    await bestEffortStep(this.db, "knowledge_reindex", async () => {
      indexed = await new RetrievalProjectionService(this.db, knowledgeRetrievalRegistry)
        .reindexTogether(identity.spaceId, objects.map(([objectType, objectId]) => ({ objectType, objectId })));
    }, failed);
    // Its own step: the text is searchable by its words even when nothing can be queued.
    await bestEffortStep(this.db, "knowledge_embedding", () => embedAfterEdit(this.db, identity.spaceId, identity.userId, "knowledge_edit", indexed), failed);
  }

  /** The two ends of a link. One of a kind that is not indexed here is left out. */
  private async reindexLinked(identity: SpaceUserIdentity, ...ends: [string, string][]): Promise<void> {
    await this.safeReindex(identity, ...ends.flatMap(([type, id]) => isKnowledgeRetrievalObjectType(type) ? [[type, id] as [RetrievalObjectType, string]] : []));
  }

  private buildItemWhere(
    identity: SpaceUserIdentity,
    filters: {
    knowledgeKind: string | null;
      status: string | null;
      visibility: string | null;
      projectId: string | null;
      projectFolderId: string | null;
      q: string | null;
    },
  ): { where: string; params: unknown[] } {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = [
      "ki.space_id = $1",
      knowledgeItemReadableSql("so", "$2"),
    ];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filters.knowledgeKind) clauses.push(`ki.knowledge_kind = ${add(filters.knowledgeKind)}`);
    if (filters.status) clauses.push(`ki.status = ${add(filters.status)}`);
    if (filters.visibility) {
      clauses.push(contentVisibilityParamFilterSql("so", add(filters.visibility)));
    }
    if (filters.projectId) clauses.push(`so.primary_project_id = ${add(filters.projectId)}`);
    if (filters.projectFolderId) clauses.push(`so.project_folder_id = ${add(filters.projectFolderId)}`);
    if (filters.q) {
      const slot = add(`%${escapeLikePattern(filters.q)}%`);
      clauses.push(`(so.title ILIKE ${slot} ESCAPE '\\' OR ${bodyMatchSql("ki.content", slot, "$2")})`);
    }
    return { where: `WHERE ${clauses.join(" AND ")}`, params };
  }

  private buildClaimWhere(
    identity: SpaceUserIdentity,
    filters: {
      claimKind: string | null;
      status: string | null;
      subjectObjectId: string | null;
      q: string | null;
    },
  ): { where: string; params: unknown[] } {
    const params: unknown[] = [identity.spaceId, identity.userId];
    const clauses = [
      "c.space_id = $1",
      this.readableSpaceObjectClause("so"),
    ];
    const add = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    if (filters.claimKind) clauses.push(`c.claim_kind = ${add(filters.claimKind)}`);
    if (filters.status) clauses.push(`c.status = ${add(filters.status)}`);
    if (filters.subjectObjectId) clauses.push(`c.subject_object_id = ${add(filters.subjectObjectId)}`);
    if (filters.q) {
      const slot = add(`%${escapeLikePattern(filters.q)}%`);
      clauses.push(
        `(so.title ILIKE ${slot} ESCAPE '\\'`
        + ` OR ${bodyMatchSql("c.claim_text", slot, "$2")}`
        + ` OR ${bodyMatchSql("c.subject_text", slot, "$2")})`,
      );
    }
    return { where: `WHERE ${clauses.join(" AND ")}`, params };
  }

  /**
   * Runs a body-searched list in one committed snapshot when this repository
   * owns its connection (as `listNotes` does): the body candidates, their
   * lineage, the denied set, `total` and the page all read the same rows, so
   * an edit committed between them cannot make a body the reader may not
   * read move the count or the page. An existing transaction supplies its own
   * isolation.
   */
  private async inReadSnapshot<T>(read: (repository: PgKnowledgeRepository) => Promise<T>): Promise<T> {
    return withReadSnapshot(this.db, async (db) => read(db === this.db ? this : new PgKnowledgeRepository(db)));
  }

  /**
   * Adds a text query to a Knowledge item or claim list: a row matches by its
   * title, or by its body only while the reader reads the row's whole Source
   * lineage (`readableObjectLineage`, as `withSourceLineage` withholds that
   * body). Rows that match by body alone are checked first, so a body the
   * reader may not read never decides a match, the page or `total` — as a
   * Note query does (`readNoteRows`).
   */
  private async withLineageBodySearch(
    identity: SpaceUserIdentity, base: { where: string; params: unknown[] }, q: string | null,
    from: string, idColumn: string, bodyColumns: readonly string[],
  ): Promise<{ where: string; params: unknown[] }> {
    if (!q) return base;
    const params = [...base.params];
    const slot = `$${params.push(`%${escapeLikePattern(q)}%`)}`;
    const titleMatch = `so.title ILIKE ${slot} ESCAPE '\\'`;
    const bodyMatch = `(${bodyColumns.map(column => bodyMatchSql(column, slot, "$2")).join(" OR ")})`;
    const candidates = await this.db.query<{ id: string }>(
      `SELECT ${idColumn} AS id FROM ${from} ${base.where} AND (${titleMatch}) IS NOT TRUE AND ${bodyMatch}`,
      params,
    );
    const ids = candidates.rows.map(row => row.id);
    const readable = await readableObjectLineage(this.db, identity, ids.map(id => ({ resource_type: "space_object", id })));
    const denied = ids.filter(id => !readable.has(`space_object:${id}`));
    const lineage = denied.length ? ` AND ${idColumn} <> ALL($${params.push(denied)}::varchar[])` : "";
    return { where: `${base.where} AND (${titleMatch} OR (${bodyMatch}${lineage}))`, params };
  }

  private readableSpaceObjectClause(alias: string, userParam = "$2"): string {
    return contentReadSql("space_object", alias, userParam);
  }

  /**
   * A Knowledge item's or claim's text is derived from its Sources, so the
   * reader gets it only while they read its whole Source lineage
   * (`readableObjectLineage`: an item's provenance; a claim's evidence
   * connections, cited objects — a Note's captured text, a cited claim's own
   * evidence — and typed references, whether or not the reader sees those
   * evidence rows). Otherwise the row is read at summary level, as a Note list
   * row whose lineage is hidden, and its excerpt is withheld with the body.
   */
  private async withSourceLineage<Row extends { id: string; effective_access_level: string; excerpt: string | null }>(
    identity: SpaceUserIdentity, rows: ReadonlyArray<Row | null>,
  ): Promise<Row[]> {
    const present = rows.filter((row): row is Row => !!row);
    const readable = await readableObjectLineage(this.db, identity, present.map(row => ({ resource_type: "space_object", id: row.id })));
    return present.map(row => readable.has(`space_object:${row.id}`) ? row : { ...row, effective_access_level: "summary", excerpt: null });
  }

  private async getVisibleItemRow(identity: SpaceUserIdentity, itemId: string): Promise<WithAccessLevel<KnowledgeItemRow> | null> {
    const result = await this.db.query<WithAccessLevel<KnowledgeItemRow>>(
      `SELECT ${knowledgeItemColumnsWithAccess("$3")}
         FROM ${KNOWLEDGE_ITEM_FROM}
        WHERE ki.object_id = $1 AND ki.space_id = $2
          AND ${contentReadSql("space_object", "so", "$3")}`,
      [itemId, identity.spaceId, identity.userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Ontology surfaces delegate to `PgOntologyRepository`. The public routes stay
   * at `/api/v1/knowledge/`. Moving them would be a client-visible break.
   * Implementation and ownership live with the ontology (ADR 0012 decision 3,
   * B12I).
   */
  private ontology(): PgOntologyRepository {
    return new PgOntologyRepository(this.db, {
      insertProposal: (identity, input) => this.insertKnowledgeProposal(identity, input),
      getVisibleClaimRow: (identity, claimId) => this.getVisibleClaimRow(identity, claimId),
      requireVisibleSpaceObject: (identity, objectId, message) =>
        this.requireVisibleSpaceObject(identity, objectId, message),
    });
  }

  listObjectProfiles(...args: Parameters<PgOntologyRepository["listObjectProfiles"]>) {
    return this.ontology().listObjectProfiles(...args);
  }

  getObjectProfile(...args: Parameters<PgOntologyRepository["getObjectProfile"]>) {
    return this.ontology().getObjectProfile(...args);
  }

  proposeObjectProfileCreate(...args: Parameters<PgOntologyRepository["proposeObjectProfileCreate"]>) {
    return this.ontology().proposeObjectProfileCreate(...args);
  }

  proposeObjectProfileUpdate(...args: Parameters<PgOntologyRepository["proposeObjectProfileUpdate"]>) {
    return this.ontology().proposeObjectProfileUpdate(...args);
  }

  proposeObjectProfileDeprecate(...args: Parameters<PgOntologyRepository["proposeObjectProfileDeprecate"]>) {
    return this.ontology().proposeObjectProfileDeprecate(...args);
  }

  proposeObjectProfileArchive(...args: Parameters<PgOntologyRepository["proposeObjectProfileArchive"]>) {
    return this.ontology().proposeObjectProfileArchive(...args);
  }

  exportObjectSchema(...args: Parameters<PgOntologyRepository["exportObjectSchema"]>) {
    return this.ontology().exportObjectSchema(...args);
  }

  proposeObjectRelation(...args: Parameters<PgOntologyRepository["proposeObjectRelation"]>) {
    return this.ontology().proposeObjectRelation(...args);
  }

  importObjectSchemaManifest(...args: Parameters<PgOntologyRepository["importObjectSchemaManifest"]>) {
    return this.ontology().importObjectSchemaManifest(...args);
  }



  private async getVisibleClaimRow(identity: SpaceUserIdentity, claimId: string): Promise<WithAccessLevel<ClaimRow> | null> {
    const result = await this.db.query<WithAccessLevel<ClaimRow>>(
      `SELECT ${claimColumnsWithAccess("$3")}
         FROM ${CLAIM_FROM}
        WHERE c.object_id = $1 AND c.space_id = $2
          AND ${contentReadSql("space_object", "so", "$3")}`,
      [claimId, identity.spaceId, identity.userId],
    );
    return result.rows[0] ?? null;
  }

  private async hasActiveSupersedingClaimRelation(spaceId: string, claimId: string): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `SELECT r.id
         FROM object_relations r
         JOIN space_objects from_so
           ON from_so.id = r.from_object_id
          AND from_so.space_id = r.space_id
          AND from_so.object_type = 'claim'
          AND from_so.deleted_at IS NULL
         JOIN space_objects to_so
           ON to_so.id = r.to_object_id
          AND to_so.space_id = r.space_id
          AND to_so.object_type = 'claim'
          AND to_so.deleted_at IS NULL
        WHERE r.space_id = $1
          AND r.to_object_id = $2
          AND r.link_type = 'supersedes'
          AND r.status = 'active'
        LIMIT 1`,
      [spaceId, claimId],
    );
    return Boolean(result.rows[0]);
  }

  private async getObjectRelationRow(identity: SpaceUserIdentity, relationId: string): Promise<ObjectRelationRow | null> {
    const result = await this.db.query<ObjectRelationRow>(
      `SELECT ${OBJECT_RELATION_COLUMNS}
         FROM object_relations
        WHERE id = $1 AND space_id = $2`,
      [relationId, identity.spaceId],
    );
    return result.rows[0] ?? null;
  }







  private async validateObjectProfileProposalFields(
    identity: SpaceUserIdentity,
    baseObjectType: string,
    key: string,
    body: Record<string, unknown>,
    options: { validateWhenFieldsAbsent: boolean },
  ): Promise<ObjectProfileProposalFieldValidation> {
    const row = await this.ontology().activeObjectProfileByKey(identity, baseObjectType, key);
    if (!row) return {};
    const fields = objectProfileFieldValuesInput(body, options.validateWhenFieldsAbsent);
    if (!fields) return {};
    const result = validateObjectProfileFieldSchema(row.field_schema_json, fields);
    const validation = {
      object_profile_id: row.id,
      object_profile: row.key,
      object_profile_label: row.label,
      enforcement: result.enforcement,
      ok: result.errors.length === 0,
      errors: result.errors,
      warnings: result.enforcement === "strict" ? [] : result.errors,
    };
    if (result.enforcement === "strict" && result.errors.length > 0) {
      throw new KnowledgeProfileValidationError(`object_profile_fields invalid: ${result.errors.join("; ")}`);
    }
    return { fields, validation };
  }



  /** The claim's evidence the reader may see now (`readableClaimSourceRows`). */
  private listClaimSourceRows(
    identity: SpaceUserIdentity,
    claimId: string,
    withheld: boolean,
  ): Promise<Record<string, unknown>[]> {
    return readableClaimSourceRows(this.db, identity, claimId, withheld);
  }

  /** Gated for the same reason as {@link getNoteRow}: it backs reads and writes. */
  /**
   * A Source record's body (`raw_text`, `content_ref`, its summary and
   * metadata) is copied from the connections its metadata names, so the reader
   * gets it only while they read that whole lineage (`readableObjectLineage`,
   * the same rule the model channel and the links citing it answer to; a
   * malformed connection field cannot be verified). Otherwise the record is
   * read at summary level, its summary withheld with the body, as a Knowledge
   * item's excerpt is (`withSourceLineage`).
   */
  private async withSourceRecordLineage(
    identity: SpaceUserIdentity, row: WithAccessLevel<SourceRow> | null,
  ): Promise<(WithAccessLevel<SourceRow> & { lineage_withheld: boolean }) | null> {
    if (!row) return null;
    const readable = await readableObjectLineage(this.db, identity, [{ resource_type: "space_object", id: row.id }]);
    return readable.has(`space_object:${row.id}`)
      ? { ...row, lineage_withheld: false }
      : { ...row, effective_access_level: "summary", summary: null, lineage_withheld: true };
  }

  private async getSourceRow(identity: SpaceUserIdentity, sourceId: string): Promise<WithAccessLevel<SourceRow> | null> {
    const result = await this.db.query<WithAccessLevel<SourceRow>>(
      `SELECT ${sourceColumnsWithAccess("$3")}
         FROM ${SOURCE_FROM}
        WHERE s.object_id = $1 AND s.space_id = $2
          AND ${contentReadSql("space_object", "so", "$3")}`,
      [sourceId, identity.spaceId, identity.userId],
    );
    return result.rows[0] ?? null;
  }

  /** Operation admission: the same read gate a jot or link target uses. */
  async requireVisibleObject(identity: SpaceUserIdentity, objectId: string): Promise<void> {
    await this.requireVisibleSpaceObject(identity, objectId, "Object not found");
  }

  /** Current Note write reach for a result or replay, without taking locks. */
  async requireNoteWriteReach(identity: SpaceUserIdentity, noteId: string): Promise<void> {
    const note = await this.requireWritableNote(identity, noteId);
    if (note.primary_project_id) await assertProjectWriterForMutation(this.db, identity.spaceId, note.primary_project_id, identity.userId);
  }

  /**
   * The body of a Note this person may write, held for {@link appendReadingExcerpt} in the same transaction. The Reader
   * decides on it whether a reference is there already, and `held` the Note's Project before the document.
   */
  async holdNoteBody(identity: SpaceUserIdentity, noteId: string, held: { project_id: string | null }): Promise<{ version: number; doc: Record<string, unknown> }> {
    await this.authorizeNoteControl(identity, noteId, held);
    const row = (await this.db.query<{ version: number; content_json: Record<string, unknown> | null }>(
      "SELECT version, content_json FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE", [noteId, identity.spaceId])).rows[0];
    if (!row) throw new HttpError(404, "Note not found");
    return { version: row.version, doc: row.content_json ?? {} };
  }

  /** Adds a Reader reference at the end of a held Note. It carries an id and no Source lineage: see {@link sourceLineageReadable}. */
  async appendReadingExcerpt(
    identity: SpaceUserIdentity, noteId: string, held: { version: number; doc: Record<string, unknown> }, excerptId: string, agent?: { runId: string | null },
  ): Promise<void> {
    await this.writeHeldNote(identity, noteId, held.version, withReadingExcerpt(held.doc, excerptId), agent);
  }

  /** The next version of a held Note, by the person or by an Agent that writes for them. A Note names only a Run of its own Space. Returns its number. */
  async writeHeldNote(identity: SpaceUserIdentity, noteId: string, version: number, doc: Record<string, unknown>, agent?: { runId: string | null }): Promise<number> {
    return withNoteWrites(this.db, async (scope) => {
      const written = await scope.write({
        spaceId: identity.spaceId, noteId, expectVersion: version, userId: identity.userId, content: { kind: "doc", doc },
        ...(agent ? { source: "ai_adhoc" as const, runId: agent.runId } : { source: "user_edit" as const }),
      });
      if (written.outcome !== "written") throw new HttpError(409, "The note changed meanwhile; try again");
      return written.note.version;
    });
  }

  private async requireVisibleSpaceObject(
    identity: SpaceUserIdentity,
    objectId: string,
    notFoundMessage: string,
  ): Promise<SpaceObjectRow> {
    const object = await this.getVisibleSpaceObjectRow(identity, objectId);
    if (!object) throw new HttpError(404, notFoundMessage);
    return object;
  }

  private async getVisibleSpaceObjectRow(identity: SpaceUserIdentity, objectId: string): Promise<SpaceObjectRow | null> {
    const result = await this.db.query<SpaceObjectRow>(
      `SELECT id, space_id, object_type, title,
              ${objectStatusScalarSql("so")} AS status, visibility,
              owner_user_id, primary_project_id, project_folder_id, created_by_user_id
         FROM space_objects so
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL
          AND ${contentReadSql("space_object", "so", "$3")}`,
      [objectId, identity.spaceId, identity.userId],
    );
    return result.rows[0] ?? null;
  }

  private async normalizeClaimSources(identity: SpaceUserIdentity, rawSources: unknown): Promise<Record<string, unknown>[]> {
    const sources = Array.isArray(rawSources) ? rawSources : [];
    const normalized: Record<string, unknown>[] = [];
    for (const raw of sources) {
      const source = optionalObject(raw);
      if (!source) throw new HttpError(422, "claim source entries must be objects");
      const sourceObjectId = optionalString(source.source_object_id);
      if (sourceObjectId) {
        const sourceObject = await this.requireVisibleSpaceObject(identity, sourceObjectId, "Claim source object not found");
        // `Evidenceable` decides what may back a claim, rather than every
        // caller deciding for itself.
        assertEvidenceableObjectType(sourceObject.object_type);
      }
      const sourceConnectionId = optionalString(source.source_connection_id);
      if (sourceConnectionId) await this.requireSourceConnection(identity, sourceConnectionId);
      const sourceRefType = optionalString(source.source_ref_type);
      const sourceRefId = optionalString(source.source_ref_id);
      if ((sourceRefType && !sourceRefId) || (!sourceRefType && sourceRefId)) {
        throw new HttpError(422, "source_ref_type and source_ref_id must be provided together");
      }
      if (sourceRefType && !CLAIM_SOURCE_REF_TYPES.has(sourceRefType)) throw new HttpError(422, "invalid source_ref_type");
      if (sourceRefType && !sourceConnectionId) {
        throw new HttpError(422, "source_ref entries require source_connection_id");
      }
      if (!sourceObjectId && !sourceConnectionId && !sourceRefType) {
        throw new HttpError(422, "claim source requires source_object_id, source_connection_id, or source_ref_type/source_ref_id");
      }
      const evidenceRole = requiredString(source.evidence_role ?? "supports", "evidence_role");
      if (!CLAIM_EVIDENCE_ROLES.has(evidenceRole)) throw new HttpError(422, "invalid evidence_role");
      const sourceTrust = optionalString(source.source_trust);
      if (sourceTrust && !CLAIM_SOURCE_TRUST_LEVELS.has(sourceTrust)) throw new HttpError(422, "invalid source_trust");
      normalized.push({
        source_object_id: sourceObjectId,
        source_ref_type: sourceRefType,
        source_ref_id: sourceRefId,
        source_connection_id: sourceConnectionId,
        source_policy_snapshot: optionalObject(source.source_policy_snapshot) ?? optionalObject(source.source_policy_snapshot_json) ?? {},
        locator: optionalString(source.locator),
        quote_excerpt: optionalString(source.quote_excerpt),
        evidence_role: evidenceRole,
        source_trust: sourceTrust,
        confidence: confidence(source.confidence),
        metadata: optionalObject(source.metadata) ?? {},
      });
    }
    return normalized;
  }

  private async requireSourceConnection(identity: SpaceUserIdentity, connectionId: string): Promise<void> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM source_connections
        WHERE id = $1 AND space_id = $2 AND deleted_at IS NULL`,
      [connectionId, identity.spaceId],
    );
    if (!result.rows[0]) throw new HttpError(404, "Claim source connection not found");
  }

  private async listKnowledgeSourceRefs(identity: SpaceUserIdentity, itemId: string): Promise<Record<string, unknown>[]> {
    const rows = await this.db.query<ProvenanceLinkRow>(
      `SELECT source_type, source_id, source_trust, evidence_json, created_at
         FROM provenance_links
        WHERE space_id = $1 AND target_type = 'knowledge' AND target_id = $2
        ORDER BY created_at ASC, source_type ASC, source_id ASC`,
      [identity.spaceId, itemId],
    );
    return rows.rows.map((row) => ({
      source_type: row.source_type,
      source_id: row.source_id,
      source_trust: row.source_trust,
      evidence_json: optionalObject(row.evidence_json),
      created_at: dateIso(row.created_at),
    }));
  }

  /**
   * A link requires both endpoints to remain readable. Its quote, locator and
   * note may restate either endpoint's body, so both must grant full access.
   */
  private async listKnowledgeItemSourceLinks(
    column: "knowledge_item_id" | "source_id",
    value: string,
    identity: SpaceUserIdentity,
    logRead = true,
  ): Promise<Record<string, unknown>[]> {
    // The links and the lineage of both ends from one snapshot, so a Source updated between them never lends
    // its new connections to a quote of the version read; the audit is written after it.
    const links = await this.inReadSnapshot(repository => repository.readKnowledgeItemSourceLinks(column, value, identity));
    const full=links.filter(row=>row.effective_access_level==='full');
    // A redisplay of a card whose read was already recorded records nothing.
    if (logRead && full.length) try { await new ContentAccessAuditService(this.db).recordReads({spaceId:identity.spaceId,resourceType:'space_object',resourceIds:[...new Set(full.flatMap(row=>[String(row.knowledge_item_id),String(row.source_id)]))],viewerUserId:identity.userId,accessType:'detail'}); }
    catch (error) { throw contentAuditFailure(error); }
    // `content_withheld` says which rows were read (and recorded) in full, whatever their quote holds.
    return links.map(({ effective_access_level, ...row }) => normalizeDates(
      bodyWithheld(effective_access_level) ? { ...row, locator: null, quote: null, note: null, content_withheld: true } : { ...row, content_withheld: false },
    ));
  }

  private async readKnowledgeItemSourceLinks(
    column: "knowledge_item_id" | "source_id",
    value: string,
    identity: SpaceUserIdentity,
  ): Promise<WithAccessLevel<Record<string, unknown>>[]> {
    const definition = contentResourceDefinition("space_object")!;
    const rows = await this.db.query<WithAccessLevel<Record<string, unknown>>>(
      `SELECT link.id, link.space_id, link.knowledge_item_id, link.source_id, link.relation_type,
              link.locator, link.quote, link.note, link.confidence, link.created_by_user_id, link.created_at,
              CASE WHEN ${contentAccessLevelSql({ definition, alias: "item_object", userExpr: "$3" })} = 'full'
                     AND ${contentAccessLevelSql({ definition, alias: "source_object", userExpr: "$3" })} = 'full'
                   THEN 'full' ELSE 'summary' END AS effective_access_level
         FROM knowledge_item_sources link
         JOIN space_objects item_object ON item_object.id = link.knowledge_item_id AND item_object.space_id = link.space_id
         JOIN space_objects source_object ON source_object.id = link.source_id AND source_object.space_id = link.space_id
        WHERE link.${column} = $1 AND link.space_id = $2
          AND item_object.deleted_at IS NULL AND source_object.deleted_at IS NULL
          AND ${contentReadSql("space_object", "item_object", "$3")}
          AND ${contentReadSql("space_object", "source_object", "$3")}
        ORDER BY link.created_at DESC, link.id DESC`,
      [value, identity.spaceId, identity.userId],
    );
    // A link quotes its Source object, so it shows only while the reader reads that Source's
    // whole lineage (its connection live and admitting them), as claim evidence does.
    // Its quote, locator and note sit between the item and that Source, so they show in full only
    // while the reader also reads the item's own lineage — both ends, as the model channel attributes it.
    const readable = await readableObjectLineage(this.db, identity,
      rows.rows.flatMap(row => [{ resource_type: "space_object", id: String(row.source_id) }, { resource_type: "space_object", id: String(row.knowledge_item_id) }]));
    return rows.rows.filter(row => readable.has(`space_object:${String(row.source_id)}`)).map(row =>
      readable.has(`space_object:${String(row.knowledge_item_id)}`) ? row : { ...row, effective_access_level: "summary" as const });
  }

  /**
   * The shared lookup behind every single-note read *and* mutation.
   *
   * It applies the read gate. `updateNote`, `deleteNote`, and `rollbackNote`
   * all gate on this row's existence, so a caller cannot mutate a note it
   * cannot see.
   */
  private getNoteRow(identity: SpaceUserIdentity, noteId: string, personal = false): Promise<WithAccessLevel<NoteRow> | null> {
    return this.readNoteRow<NoteRow>(identity, noteId, personal, "full");
  }

  /** {@link getNoteRow} without the body, which can be large: for a check, or a reader that already holds it. */
  private getNoteHead(identity: SpaceUserIdentity, noteId: string, personal = false): Promise<WithAccessLevel<NoteHeadRow> | null> {
    return this.readNoteRow<NoteHeadRow>(identity, noteId, personal, "head");
  }

  private async readNoteRow<Row extends NoteHeadRow>(
    identity: SpaceUserIdentity, noteId: string, personal: boolean, part: "head" | "full",
  ): Promise<WithAccessLevel<Row> | null> {
    const result = await this.db.query<WithAccessLevel<Row>>(
      `SELECT ${noteColumnsWithAccess("$3", part)}
         FROM ${NOTE_FROM}
         ${notePlacementsJoin("$3")}
        WHERE n.object_id = $1 AND n.space_id = $2
          AND ${contentReadSql("space_object", "so", "$3", { includeOversight: !personal })}
          ${personal ? `AND (${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "so",
            userExpr: "$3", includeOversight: false })}) = 'full'` : ""}`,
      [noteId, identity.spaceId, identity.userId],
    );
    const row = result.rows[0];
    if (!row) return null;
    // A Note's Source lineage (its own, or inherited from the Notes its text was
    // derived from) answers for its body like retrieval's Source gate: a viewer
    // the lineage Sources no longer admit sees neither the Note nor its history.
    if (!(await sourceLineageReadable(this.db, identity.spaceId, "note", [noteId], { viewerUserId: identity.userId }))) return null;
    return row;
  }

  /**
   * A Project share widens read scope only. Mutating a Project-owned note still
   * requires writer authority in the Project that owns its governance scope.
   * Return the same 404 as the content gate so viewer/shared-reader denials do
   * not turn mutation routes into a Project-membership oracle.
   */
  private async requireWritableNote(identity: SpaceUserIdentity, noteId: string): Promise<NoteHeadRow> {
    const note = await this.getNoteHead(identity, noteId);
    if (!note) throw new HttpError(404, "Note not found");
    await assertWritableSpaceObject(this.db, identity, noteId, "Note not found");
    return note;
  }

  /**
   * Resolve the existing capture note for one target inside one scope.
   *
   * The owner dimension is what keeps the two kinds of note about the same
   * object apart. A jot from an evidence card is team material and passes
   * `null`; a marginalia capture passes its owner. Without the split the
   * shared jot would find the caller's own private note first — it is linked
   * to the same object and the caller can read it — and quietly append team
   * material into something no teammate can see.
   *
   * The two branches deliberately key on different things. Marginalia keys on
   * the binding columns, which are also its uniqueness key, so the lookup can
   * never miss a row the index would reject — deleting the note's link, which
   * the note editor offers, must not turn the next capture into a constraint
   * violation. The shared jot keys on the link, which is all a team note about
   * an object has, and additionally refuses a `private` note: a binding can be
   * cleared (by an archive, say) while the note stays private, and "no binding"
   * alone would then read as "team note".
   */
  async noteForJotTarget(
    identity: SpaceUserIdentity,
    targetId: string,
    projectId: string | null,
    marginaliaOwnerUserId: string | null = null,
  ): Promise<string | null> {
    const candidates = await this.db.query<{ note_id: string }>(
      `SELECT n.object_id AS note_id
         FROM notes n
         JOIN space_objects note_so
           ON note_so.id = n.object_id
          AND note_so.space_id = n.space_id
          AND note_so.object_type = 'note'
          AND note_so.deleted_at IS NULL
        WHERE n.space_id = $1
          AND n.status = 'active'
          AND note_so.primary_project_id IS NOT DISTINCT FROM $3::varchar
          AND CASE WHEN $4::varchar IS NULL
                   THEN n.marginalia_owner_user_id IS NULL
                        AND note_so.visibility <> 'private'
                        AND EXISTS (
                          SELECT 1 FROM note_links nl
                           WHERE nl.space_id = n.space_id
                             AND nl.from_object_id = n.object_id
                             AND nl.to_object_id = $2
                             AND nl.status = 'active')
                   ELSE n.marginalia_owner_user_id = $4::varchar
                        AND n.marginalia_target_object_id = $2
              END
        ORDER BY note_so.created_at ASC, n.object_id ASC`,
      [identity.spaceId, targetId, projectId, marginaliaOwnerUserId],
    );
    for (const candidate of candidates.rows) {
      if (await this.getNoteHead(identity, candidate.note_id)) return candidate.note_id;
    }
    return null;
  }

  private async getNoteCollectionRow(
    identity: SpaceUserIdentity,
    collectionId: string,
  ): Promise<NoteCollectionRow | null> {
    const rows = await this.listVisibleNoteCollectionRows(identity);
    return rows.find((row) => row.id === collectionId) ?? null;
  }

  private async requireNoteCollection(identity: SpaceUserIdentity, collectionId: string): Promise<void> {
    if (!(await this.getNoteCollectionRow(identity, collectionId))) {
      throw new HttpError(404, "Note collection not found");
    }
  }


  private async insertKnowledgeProposal(inputIdentity: SpaceUserIdentity, input: {
    proposalType: string;
    title: string;
    payload: Record<string, unknown>;
    rationale: string;
    projectFolderId: string | null;
    projectId: string | null;
    visibility: "private" | "space_shared" | "selected_users";
    riskLevel?: "low" | "medium" | "high" | "critical";
  }): Promise<ProposalOut> {
    const now = new Date();
    const row = await insertProposalRow(this.db, {
      spaceId: inputIdentity.spaceId,
      proposalType: input.proposalType,
      title: input.title,
      payload: input.payload,
      rationale: input.rationale,
      projectFolderId: input.projectFolderId,
      projectId: input.projectId,
      createdByUserId: inputIdentity.userId,
      visibility: input.visibility,
      riskLevel: input.riskLevel ?? "low",
    });
    return proposalToOut(row, now);
  }
}

/** A document the editor opens as it is; anything else it builds from the plain text. */
function hasDocumentBody(value: unknown): boolean {
  const body = optionalObject(value);
  return body?.type === "doc" && Array.isArray(body.content) && body.content.length > 0;
}

/** The first words of a Note the reader has in full, on one line. Its summary is not kept up with the body. */
export const NOTE_EXCERPT_SQL = (note: string, object: string) =>
  `left(btrim(regexp_replace(COALESCE(NULLIF(left(${note}.plain_text, 600), ''), ${object}.summary, ''), '(\\s|(^|\\n)[ \\t]*- \\[[ xX]\\] )+', ' ', 'g')), 160)`;

/** A Project's own folder and every visible one beneath it. */
function noteFolderSubtree(rows: NoteCollectionRow[], projectId: string): string[] {
  const visible = rows.filter(row => !row.is_hidden);
  return folderSubtree(visible, visible.flatMap(row => row.project_id === projectId ? [row.id] : []));
}

/** These folders and every one beneath them. */
function folderSubtree(rows: readonly { id: string; parent_id: string | null }[], roots: string[]): string[] {
  const children = new Map<string, string[]>();
  for (const row of rows) if (row.parent_id) children.set(row.parent_id, [...children.get(row.parent_id) ?? [], row.id]);
  const found = new Set(roots);
  for (const id of found) for (const child of children.get(id) ?? []) found.add(child);
  return [...found];
}

/** Chinese titles by pinyin, numbers by their value. */
const titleOrder = new Intl.Collator("zh-Hans-u-co-pinyin", { numeric: true });

function myNotesFolder(row: NoteCollectionRow, projectId: string | null, parentId: string | null, homes?: Map<string, string>): MyNotesFolder {
  const home = homes?.get(row.id);
  return {
    id: row.id, space_id: row.space_id, name: row.name, parent_id: parentId,
    project_id: projectId, sort_order: Number(row.sort_order), ...(home && { home_note_id: home }),
  };
}

/**
 * The membership join exists only to answer "is this note in *that* folder,
 * and where in its order" — a single collection, so it contributes at most
 * one row. Do not join it unconditionally. Every note would be multiplied
 * by its placements, and the page rows and the DISTINCT count would
 * disagree for any note filed in two folders.
 */
function noteMembershipJoin(filters: NoteScopeFilters): string {
  const personal = filters.personalPlacement ? `
    LEFT JOIN note_collection_items personal_native
      ON personal_native.note_id = n.object_id AND personal_native.space_id = n.space_id
      AND personal_native.collection_id = $3
    CROSS JOIN LATERAL (
      SELECT CASE WHEN ($4::jsonb -> n.object_id ->> 'removed')::boolean IS TRUE THEN NULL
        ELSE COALESCE(($4::jsonb -> n.object_id ->> 'position')::double precision, personal_native.sort_order)
        END AS rank
    ) personal_position` : "";
  return personal + (filters.collectionId
    ? `LEFT JOIN note_collection_items nci_filter
         ON nci_filter.note_id = n.object_id
        AND nci_filter.space_id = n.space_id`
    : "");
}

/** The Note list's order: a folder's own order, shared review Notes first, then newest. */
function noteListOrder(filters: NoteScopeFilters): string {
  if (filters.personalPage) return `${filters.personalPlacement ? "personal_position.rank ASC," : ""}
    so.updated_at DESC, n.object_id COLLATE "C" DESC`;
  return `${filters.collectionId ? "nci_filter.sort_order ASC," : ""}
          ${filters.reviewSharedNotes ? "(n.project_role IS NOT NULL AND n.role_project_id = so.primary_project_id) DESC NULLS LAST," : ""}
          so.updated_at DESC, n.object_id DESC`;
}

function buildNoteScope(
  identity: SpaceUserIdentity,
  filters: NoteScopeFilters,
): { where: string; params: unknown[] } {
  const params: unknown[] = [identity.spaceId];
  const clauses = ["n.space_id = $1"];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  // The list uses the same content gate as `getNoteRow`. A list that returns
  // what a detail read refuses would publish every note in the Space.
  clauses.push(contentReadSql("space_object", "so", add(identity.userId), { includeOversight: !filters.personalPage }));
  if (filters.personalPlacement) {
    params.push(filters.personalPlacement.folder, JSON.stringify(filters.personalPlacement.entries));
    clauses.push("personal_position.rank IS NOT NULL");
  }
  if (filters.personalPlacements) {
    const folders = Object.keys(filters.personalPlacements);
    const placed = folders.flatMap(id => Object.entries(filters.personalPlacements![id]!).flatMap(([note, entry]) => entry.removed ? [] : [note]));
    const removed = Object.fromEntries(folders.map(id => [id, Object.keys(filters.personalPlacements![id]!)
      .filter(note => filters.personalPlacements![id]![note]!.removed)]));
    clauses.push(`(n.object_id = ANY(${add(placed)}::varchar[]) OR EXISTS (SELECT 1 FROM note_collection_items own
      WHERE own.note_id = n.object_id AND own.space_id = n.space_id AND own.collection_id = ANY(${add(folders)}::varchar[])
        AND NOT COALESCE((${add(JSON.stringify(removed))}::jsonb -> own.collection_id) ? n.object_id, false)))`);
  }
  if (filters.excludeIds?.length) clauses.push(`n.object_id <> ALL(${add(filters.excludeIds)}::varchar[])`);
  const personal = filters.personalPage;
  if (!personal?.lookup) clauses.push(filters.status ? `n.status = ${add(filters.status)}` : "n.status <> 'deleted'");
  if (personal) clauses.push(`(${contentAccessLevelSql({
    definition: contentResourceDefinition("space_object")!, alias: "so", userExpr: "$2", includeOversight: false,
  })}) = 'full'`);
  if (personal?.view === "recent") clauses.push("so.updated_at >= now() - interval '30 days'");
  if (personal?.tag) {
    const tag = add(normalizeNoteTag(personal.tag.replace(/^#/, "")));
    clauses.push(`EXISTS (SELECT 1 FROM note_tags tag WHERE tag.space_id=n.space_id AND tag.note_id=n.object_id AND tag.tag=${tag})`);
  }
  if (personal?.starred) clauses.push(`n.object_id = ANY(${add(personal.starred)}::varchar[])`);
  if (personal?.before) {
    const date = `(so.updated_at, n.object_id COLLATE "C") < (${add(personal.before)}::timestamptz, ${add(personal.after_id)}::varchar)`;
    if (personal.after_rank !== undefined && filters.personalPlacement) {
      const rank = add(personal.after_rank);
      clauses.push(`(personal_position.rank > ${rank} OR (personal_position.rank = ${rank} AND ${date}))`);
    } else clauses.push(date);
  }
  let projectScope = filters.projectId ? `so.primary_project_id = ${add(filters.projectId)}` : null;
  if (projectScope && filters.unfiledOutside?.length) projectScope = `(${projectScope} AND NOT EXISTS (SELECT 1 FROM note_collection_items filed
      WHERE filed.note_id = n.object_id AND filed.space_id = n.space_id AND filed.collection_id = ANY(${add(filters.unfiledOutside)}::varchar[])))`;
  const combineProjectAndPlacements = projectScope && filters.includeProjectNotes && filters.collectionIds?.length;
  if (projectScope && !combineProjectAndPlacements) clauses.push(projectScope);
  if (filters.reviewSharedNotes) clauses.push("so.visibility = 'space_shared'");
  if (filters.recallAudience) {
    if (!projectScope) clauses.push("so.primary_project_id IS NULL AND so.visibility='private' AND so.owner_user_id=$2");
    const audience = add(filters.recallAudience);
    const level = contentAccessLevelSql({
      definition: contentResourceDefinition("space_object")!, alias: "so",
      userExpr: "reader.user_id", includeOversight: false,
    });
    clauses.push(`NOT EXISTS (SELECT 1 FROM unnest(${audience}::varchar[]) AS reader(user_id)
      WHERE (${level}) IS DISTINCT FROM 'full')`);
  }
  if (filters.collectionId) {
    clauses.push(`nci_filter.collection_id = ${add(filters.collectionId)}`);
    clauses.push(noteCollectionReadableSql("nci_filter.collection_id", "nci_filter.space_id", "$2"));
  }
  // `collection_ids` restricts to a *set* of folders — the hoisted subtree a
  // notes surface is focused on — where `collection_id` selects one folder's
  // ordered contents. A search run while hoisted must not reach outside the
  // subtree, and filtering only what is drawn is the wrong half of that.
  //
  // EXISTS rather than a predicate on the joined row: a note may sit in several
  // of the scoped folders at once (multi-placement is expressible and kept), and
  // a join predicate would return it once per placement.
  if (filters.collectionIds?.length) {
    const placementScope = `EXISTS (SELECT 1 FROM note_collection_items nci_scope
                WHERE nci_scope.note_id = n.object_id
                  AND nci_scope.space_id = n.space_id
                  AND nci_scope.collection_id = ANY(${add(filters.collectionIds)}::varchar[])
                  AND ${noteCollectionReadableSql("nci_scope.collection_id", "nci_scope.space_id", "$2")})`;
    clauses.push(combineProjectAndPlacements ? `(${projectScope} OR ${placementScope})` : placementScope);
  }
  return { where: `WHERE ${clauses.join(" AND ")}`, params };
}

interface ObjectProfileProposalFieldValidation {
  fields?: Record<string, unknown>;
  validation?: Record<string, unknown>;
}

interface ParsedObjectProfileField {
  key: string;
  type: string | null;
  required: boolean;
  minLength: number | null;
  maxLength: number | null;
  min: number | null;
  max: number | null;
  values: string[] | null;
}

function objectProfileFieldValuesInput(
  body: Record<string, unknown>,
  validateWhenFieldsAbsent: boolean,
): Record<string, unknown> | undefined {
  if (!Object.hasOwn(body, "object_profile_fields")) {
    return validateWhenFieldsAbsent ? {} : undefined;
  }
  const record = optionalObject(body.object_profile_fields);
  if (!record) throw new HttpError(422, "object_profile_fields must be a JSON object");
  return record;
}

function objectProfileValidationPayload(input: ObjectProfileProposalFieldValidation): Record<string, unknown> {
  return {
    ...(input.fields ? { object_profile_fields: input.fields } : {}),
    ...(input.validation ? { object_profile_validation: input.validation } : {}),
  };
}

function withObjectProfileFieldMetadata(
  metadata: Record<string, unknown>,
  fields: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!fields) return metadata;
  return { ...metadata, object_profile_fields: fields };
}

function validateObjectProfileFieldSchema(
  fieldSchema: unknown,
  values: Record<string, unknown>,
): { enforcement: "advisory" | "strict"; errors: string[] } {
  const schema = optionalObject(fieldSchema) ?? {};
  const enforcement = objectProfileSchemaEnforcement(schema);
  const fields = parseObjectProfileFields(schema);
  const errors: string[] = [];

  for (const field of fields) {
    const value = values[field.key];
    if (value === undefined || value === null || value === "") {
      if (field.required) errors.push(`${field.key} is required`);
      continue;
    }
    const typeError = objectProfileFieldTypeError(field, value);
    if (typeError) {
      errors.push(typeError);
      continue;
    }
    if (typeof value === "string") {
      if (field.minLength !== null && value.length < field.minLength) {
        errors.push(`${field.key} must be at least ${field.minLength} characters`);
      }
      if (field.maxLength !== null && value.length > field.maxLength) {
        errors.push(`${field.key} must be at most ${field.maxLength} characters`);
      }
    }
    if (typeof value === "number") {
      if (field.min !== null && value < field.min) errors.push(`${field.key} must be >= ${field.min}`);
      if (field.max !== null && value > field.max) errors.push(`${field.key} must be <= ${field.max}`);
    }
    if (field.values && !field.values.includes(String(value))) {
      errors.push(`${field.key} must be one of ${field.values.join(", ")}`);
    }
  }

  if (schema.additional_properties === false || schema.additionalProperties === false) {
    const allowed = new Set(fields.map((field) => field.key));
    for (const key of Object.keys(values)) {
      if (!allowed.has(key)) errors.push(`${key} is not allowed`);
    }
  }

  return { enforcement, errors };
}

function objectProfileSchemaEnforcement(schema: Record<string, unknown>): "advisory" | "strict" {
  const raw = optionalString(schema.enforcement)
    ?? optionalString(schema.validation_mode)
    ?? optionalString(schema.mode);
  return raw === "strict" || raw === "enforced" || raw === "required" ? "strict" : "advisory";
}

function parseObjectProfileFields(schema: Record<string, unknown>): ParsedObjectProfileField[] {
  const required = new Set(stringArray(schema.required));
  const fields: ParsedObjectProfileField[] = [];
  const seen = new Set<string>();
  const addField = (key: string, config: Record<string, unknown>) => {
    if (!OBJECT_PROFILE_KEY_PATTERN.test(key) || seen.has(key)) return;
    seen.add(key);
    fields.push({
      key,
      type: objectProfileFieldType(config),
      required: required.has(key) || config.required === true,
      minLength: integerOption(config.min_length ?? config.minLength),
      maxLength: integerOption(config.max_length ?? config.maxLength),
      min: numberValue(config.min ?? config.minimum),
      max: numberValue(config.max ?? config.maximum),
      values: stringArray(config.values ?? config.enum),
    });
  };

  const fieldArray = Array.isArray(schema.fields) ? schema.fields : [];
  for (const entry of fieldArray) {
    const config = optionalObject(entry);
    const key = optionalString(config?.key);
    if (key && config) addField(key, config);
  }

  const properties = optionalObject(schema.properties);
  if (properties) {
    for (const [key, value] of Object.entries(properties)) {
      addField(key, optionalObject(value) ?? {});
    }
  }
  return fields;
}

function objectProfileFieldType(config: Record<string, unknown>): string | null {
  const type = optionalString(config.type);
  if (!type) return null;
  const normalized = type.toLowerCase();
  return ["string", "number", "integer", "boolean", "array", "object"].includes(normalized)
    ? normalized
    : null;
}

function objectProfileFieldTypeError(field: ParsedObjectProfileField, value: unknown): string | null {
  switch (field.type) {
    case null:
      return null;
    case "string":
      return typeof value === "string" ? null : `${field.key} must be a string`;
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : `${field.key} must be a number`;
    case "integer":
      return typeof value === "number" && Number.isInteger(value) ? null : `${field.key} must be an integer`;
    case "boolean":
      return typeof value === "boolean" ? null : `${field.key} must be a boolean`;
    case "array":
      return Array.isArray(value) ? null : `${field.key} must be an array`;
    case "object":
      return optionalObject(value) ? null : `${field.key} must be an object`;
  }
  return null;
}

function integerOption(value: unknown): number | null {
  const parsed = numberValue(value);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}









function objectRelationAsKnowledgeRelationOut(row: ObjectRelationRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    from_item_id: row.from_object_id,
    to_item_id: row.to_object_id,
    link_type: row.link_type,
    status: row.status,
    confidence: row.confidence,
    evidence_summary: row.evidence_summary,
    // What the summary was drawn from, so every reader attributes it (`object_relation` lineage).
    source_claim_id: row.source_claim_id,
    source_object_id: row.source_object_id,
    source_proposal_id: row.source_proposal_id,
    created_by_user_id: row.created_by_user_id,
    created_by_agent_id: row.created_by_agent_id,
    created_from_assessment_id: null,
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
  };
}

function objectRelationAsClaimRelationOut(row: ObjectRelationRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    from_claim_id: row.from_object_id,
    to_claim_id: row.to_object_id,
    link_type: row.link_type,
    status: row.status,
    confidence: row.confidence,
    evidence_summary: row.evidence_summary,
    source_claim_id: row.source_claim_id,
    source_object_id: row.source_object_id,
    source_proposal_id: row.source_proposal_id,
    created_by_user_id: row.created_by_user_id,
    created_by_agent_id: row.created_by_agent_id,
    created_at: dateIso(row.created_at),
    updated_at: dateIso(row.updated_at),
  };
}

function objectRelationAsEntityLinkOut(row: ObjectRelationRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    source_type: row.from_object_type,
    source_id: row.from_object_id,
    target_type: row.to_object_type,
    target_id: row.to_object_id,
    link_type: row.link_type,
    confidence: row.confidence,
    status: row.status,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at),
  };
}

function noteLinkAsEntityLinkOut(row: NoteLinkRow): Record<string, unknown> {
  return {
    id: row.id,
    space_id: row.space_id,
    source_type: row.from_object_type,
    source_id: row.from_object_id,
    target_type: row.to_object_type,
    target_id: row.to_object_id,
    source_title: row.from_title,
    target_title: row.to_title,
    link_type: row.link_type,
    confidence: row.confidence,
    status: row.status,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at),
  };
}




function assertNoContentAccessUpdate(body: Record<string, unknown>): void {
  if (body.visibility !== undefined || body.access_level !== undefined || body.grants !== undefined) {
    throw new HttpError(422, "Use the content-access API to update Knowledge permissions");
  }
}

function normalizedKnowledgeVisibility(value: string): "private" | "space_shared" | "selected_users" {
  if (value === "private" || value === "space_shared" || value === "selected_users") return value;
  throw new Error(`Invalid persisted Knowledge visibility: ${value}`);
}
