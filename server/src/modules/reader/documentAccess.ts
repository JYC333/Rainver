import type { ReadingNoteDocument } from "@rainver/protocol";
import { describeVersions, fileUseSites, readVersion, type FileActor } from "../files/index.js";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { deliveredByConnection } from "../sources/connectionDelivery.js";
import { assertResearchArtifactReadable, assertResearchReportCallReadable } from "../projectResearch/reportAccess.js";
import { hasResearchOriginSql } from "../access/researchArtifactOriginSql.js";
import { retrievalArtifactWithheld } from "../retrieval/artifactRelease.js";
import { releaseGatedArtifactType } from "../retrieval/artifactDependencies.js";
import { sourceLineageReadable } from "../retrieval/sourcePolicy.js";
import { normalizeSourceConnectionReadGovernance } from "../sources/sourceConsent.js";
import type { SourceConnectionRow, SourceItemRow } from "../sources/sourceRepositoryRows.js";
import { ITEM_COLUMNS } from "../sources/sourceRepositoryRows.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { sourceConnectionDeliveredToReaderClause, sourceConnectionLiveSubscriberClause, sourceDerivedArtifactReadableClause } from "../sources/sourceItemAccess.js";
import { contentFullReadSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentRowDecision } from "../access/contentRowAccess.js";
import { canAccessProject } from "../memory/projectAccess.js";
import { readableFileVersion, versionVisibility } from "./fileVersions.js";

/*
 * The document gate for several documents at once, and who may share one. Both
 * answer for the person alone, never by oversight.
 */

export type DocumentType = ReadingNoteDocument["document_type"];
export interface DocumentRef { document_type: DocumentType; document_id: string }
export const documentKey = (of: DocumentRef): string => `${of.document_type}:${of.document_id}`;

export interface ReadableDocument extends DocumentRef {
  title: string;
  /** Opens exactly this one. */
  open_path: string;
  /** Of a version of a PDF. */
  version?: { ordinal: number; is_latest: boolean };
}

const ALONE = { includeOversight: false } as const;

/** The path that also selects the annotation, where the page of the document can do that. */
export function annotationPath(document: ReadableDocument, annotationId: string): string {
  if (document.document_type !== "file_version" && document.document_type !== "source_item") return document.open_path;
  const url = new URL(document.open_path, "http://app.invalid");
  // An item that has a PDF opens as that unless its text is asked for.
  if (document.document_type === "source_item") url.searchParams.set("view", "text");
  url.searchParams.set("annotation", annotationId);
  return url.pathname + url.search;
}

/** The path that opens a page of a PDF; null for a text, which has none. */
export function pagePath(document: ReadableDocument, pageIndex: number): string | null {
  if (document.document_type !== "file_version") return null;
  const url = new URL(document.open_path, "http://app.invalid");
  url.searchParams.set("page", String(pageIndex + 1));
  return url.pathname + url.search;
}

/**
 * Those of these documents of one Space that the person can read in full now, by `documentKey`. Versions, items and
 * snapshots are asked in one go each. A report, a notebook and a snapshot without an item have a gate for one only; the
 * caller bounds how many it asks about.
 */
export async function readableDocuments(db: Queryable, identity: SpaceUserIdentity, documents: readonly DocumentRef[]): Promise<Map<string, ReadableDocument>> {
  const ids = (type: DocumentType) => [...new Set(documents.filter((each) => each.document_type === type).map((each) => each.document_id))];
  const found = new Map<string, ReadableDocument>();
  const add = (document: ReadableDocument) => found.set(documentKey(document), document);
  for (const [id, version] of await describeVersions(db, { ...identity, ...ALONE }, ids("file_version"))) {
    add({ document_type: "file_version", document_id: id, title: version.title, open_path: version.open_path, version: { ordinal: version.ordinal, is_latest: version.is_latest } });
  }
  const named = ids("source_snapshot");
  const snapshots = named.length ? (await db.query<{ id: string; source_item_id: string | null; artifact_id: string | null }>(
    "SELECT id, source_item_id, artifact_id FROM source_snapshots WHERE space_id = $1 AND id = ANY($2::varchar[])", [identity.spaceId, named])).rows : [];
  const ofItems = snapshots.filter((snapshot) => snapshot.source_item_id);
  const items = new Map((await readableSourceItemsForDocument(db, identity, [...new Set([...ids("source_item"), ...ofItems.map((each) => each.source_item_id!)])], ALONE))
    .map((item) => [item.id, item.title]));
  const itemPath = (id: string) => `/library/items/${encodeURIComponent(id)}`;
  for (const id of ids("source_item")) if (items.has(id)) add({ document_type: "source_item", document_id: id, title: items.get(id)!, open_path: itemPath(id) });
  if (ofItems.length) {
    const own = await readableSnapshots(db, identity, ofItems.map((each) => each.id), ALONE);
    const bodies = await readableArtifactCitationTitles(db, identity, [...new Set(ofItems.flatMap((each) => each.artifact_id ?? []))], ALONE);
    for (const { id, source_item_id: item, artifact_id: body } of ofItems) {
      if (!own.has(id) || !items.has(item!) || body && await bodies.get(body)?.() === undefined) continue;
      add({ document_type: "source_snapshot", document_id: id, title: items.get(item!)!, open_path: `${itemPath(item!)}?version=${encodeURIComponent(id)}` });
    }
  }
  const single: DocumentRef[] = [
    ...snapshots.filter((snapshot) => !snapshot.source_item_id).map((snapshot) => ({ document_type: "source_snapshot" as const, document_id: snapshot.id })),
    ...ids("research_report").map((id) => ({ document_type: "research_report" as const, document_id: id })),
    ...ids("research_notebook").map((id) => ({ document_type: "research_notebook" as const, document_id: id })),
  ];
  for (const document of single) {
    try { await assertDocumentReadable(db, identity, document.document_type, document.document_id, ALONE); }
    catch (error) { if (error instanceof HttpError && error.statusCode === 404) continue; throw error; }
    add({ ...document, ...await singlePlace(db, identity.spaceId, document) });
  }
  return found;
}

/** What a document with a gate of its own is called and where it opens. The caller passed that gate. */
async function singlePlace(db: Queryable, spaceId: string, { document_type: type, document_id: id }: DocumentRef): Promise<{ title: string; open_path: string }> {
  if (type === "research_report") {
    const row = (await db.query<{ title: string; project_id: string }>("SELECT research_question AS title, project_id FROM project_research_reports WHERE space_id = $1 AND id = $2", [spaceId, id])).rows[0];
    return { title: row?.title ?? "", open_path: `/projects/${encodeURIComponent(row?.project_id ?? "")}/research/reports/${encodeURIComponent(id)}` };
  }
  if (type === "research_notebook") {
    const row = (await db.query<{ title: string }>("SELECT title FROM space_objects WHERE space_id = $1 AND id = $2", [spaceId, id])).rows[0];
    return { title: row?.title ?? "", open_path: `/knowledge/notes/${encodeURIComponent(id)}` };
  }
  const row = (await db.query<{ source_uri: string | null }>("SELECT source_uri FROM source_snapshots WHERE space_id = $1 AND id = $2", [spaceId, id])).rows[0];
  return { title: row?.source_uri ?? "", open_path: "/library/items" };
}

/**
 * Whether this person may decide that others see words of the original: they
 * manage a Source item, or a place through which they read this version of a
 * PDF, and no Source connection delivered it, there or elsewhere
 * (`deliveredByConnection`). Everything else belongs to
 * nobody in this sense: a snapshot, a report, a notebook, what a connection
 * delivered. Of a document they cannot read the answer is no.
 */
export async function mayShareOriginal(db: Queryable, actor: FileActor, document: DocumentRef): Promise<boolean> {
  const manages = async (kind: "source_item" | "project_document", ids: readonly string[]) =>
    ids.length > 0 && (await fileUseSites.find(kind)?.writes?.manageable(db, actor, ids) ?? []).length > 0;
  if (document.document_type === "source_item") {
    return (await readableSourceItemsForDocument(db, actor, [document.document_id], ALONE)).length > 0 && await manages("source_item", [document.document_id])
      && !await deliveredByConnection(db, actor.spaceId, { source_item_id: document.document_id });
  }
  if (document.document_type !== "file_version") return false;
  const uses = (await readVersion(db, { ...actor, ...ALONE }, document.document_id))?.uses.map(({ use }) => use) ?? [];
  const at = (kind: "source_item" | "project_document") => uses.filter((use) => use.kind === kind).map((use) => use.id);
  return (await manages("source_item", at("source_item")) || await manages("project_document", at("project_document")))
    && !await deliveredByConnection(db, actor.spaceId, { version_id: document.document_id });
}

// ── Safe artifact text reader ─────────────────────────────────────────────────

interface ArtifactTextRow {
  id: string;
  space_id: string;
  artifact_type: string;
  title: string;
  content: string | null;
  storage_path: string | null;
  mime_type: string | null;
  visibility: string;
  owner_user_id: string | null;
  metadata_json: Record<string, unknown> | null;
}

/** Those of these snapshots whose own content this person may read in full. Their item and Artifact are asked separately. */
export async function readableSnapshots(db: Queryable, identity: SpaceUserIdentity, ids: string[], options?: DocumentGateOptions): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT s.id FROM source_snapshots s WHERE s.space_id=$1 AND s.id=ANY($2::varchar[]) AND ${fullContentSql("source_snapshot", "s", "$3", options)}`,
    [identity.spaceId, ids, identity.userId]);
  return new Set(rows.map(row => row.id));
}

/** `includeOversight: false` judges the person alone: neither the Space's oversight nor a consent's admin admission counts. */
interface DocumentGateOptions {
  includeOversight?: boolean;
}

const fullContentSql = (type: string, alias: string, userExpr: string, options?: DocumentGateOptions) =>
  contentFullReadSql(type, alias, userExpr, options);

function artifactReaderAccessSql(alias: string, user: string, options?: DocumentGateOptions) {
  return `${fullContentSql("artifact", alias, user, options)} AND ${sourceDerivedArtifactReadableClause(alias, user, true, options)}
    AND ${roomRunReadAccessSql(`${alias}.run_id`, `${alias}.space_id`, user)}`;
}

/** Batch ordinary Artifact admission. Run dynamic dependency gates only for
 * candidates that have a research origin or a release-gated Artifact type. */
export async function readableArtifactCitationTitles(db: Queryable, identity: SpaceUserIdentity, ids: string[], options?: DocumentGateOptions) {
  const titles = new Map<string, () => Promise<string | undefined>>();
  if (!ids.length) return titles;
  const { rows } = await db.query<Pick<ArtifactTextRow, "id" | "title" | "artifact_type" | "metadata_json"> & { research_bound: boolean }>(
    `SELECT a.id, a.title, a.artifact_type, a.metadata_json, ${hasResearchOriginSql("a")} AS research_bound
       FROM artifacts a
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) AND ${artifactReaderAccessSql("a", "$3", options)}`,
    [identity.spaceId, ids, identity.userId],
  );
  for (const row of rows) {
    let result: Promise<string | undefined> | undefined;
    titles.set(row.id, () => result ??= (async () => {
      try {
        if (row.research_bound) await assertResearchArtifactReadable(db, identity, row.id, options);
        if (releaseGatedArtifactType(row.artifact_type) && await retrievalArtifactWithheld(db, identity, row, null)) return undefined;
        return row.title;
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 404) return undefined;
        throw error;
      }
    })());
  }
  return titles;
}

export async function loadVisibleArtifactForReader(
  db: Queryable,
  spaceId: string,
  userId: string,
  artifactId: string,
  auditReason: string | null = "reader artifact read",
  options?: DocumentGateOptions,
): Promise<ArtifactTextRow | null> {
  const { rows: [row = null] } = await db.query<ArtifactTextRow>(
    `SELECT a.id, a.space_id, a.artifact_type, a.title, a.content, a.storage_path, a.mime_type, a.visibility, a.owner_user_id, a.metadata_json
       FROM artifacts a
      WHERE a.id = $1 AND a.space_id = $2
        AND ${artifactReaderAccessSql("a", "$3", options)}`,
    [artifactId, spaceId, userId],
  );
  if(row)await assertResearchArtifactReadable(db,{spaceId,userId},artifactId,options);
  if(row&&await retrievalArtifactWithheld(db,{spaceId,userId},row,auditReason))return null;
  return row;
}

export async function assertArtifactReadable(
  db: Queryable,
  identity: SpaceUserIdentity,
  artifactId: string,
  notFoundMessage: string,
  auditReason?: string | null,
  options?: DocumentGateOptions,
): Promise<void> {
  const artifact = await loadVisibleArtifactForReader(db, identity.spaceId, identity.userId, artifactId, auditReason, options);
  if (!artifact) throw new HttpError(404, notFoundMessage);
}

// ── Source consent check ──────────────────────────────────────────────────────

export function isoTimestamp(value: unknown): string {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new HttpError(404, "Not found");
  return date.toISOString();
}

interface ConsentCheckInput {
  db: Queryable;
  identity: SpaceUserIdentity;
  item: SourceItemRow;
}

type ReaderConnectionConsentRow = Pick<SourceConnectionRow, "id" | "project_id" | "consent_json" | "policy_json" | "owner_user_id">;

function readerConnectionConsent(spaceId: string, connection: ReaderConnectionConsentRow) {
  return normalizeSourceConnectionReadGovernance({
    ...connection,
    space_id: spaceId,
    provider_connector_id: undefined,
    connector_key: null,
    name: "",
    status: "active",
    visibility: "private",
    access_level: "full",
    capture_policy: "reference_only",
    trust_level: "normal",
    topic_hints_json: null,
    config_json: null,
    credential_id: null,
    handler_kind: "built_in",
    active_handler_version_id: null,
    active_recipe_version_id: null,
    repair_status: "ok",
    last_handler_run_id: null,
    created_at: null,
    updated_at: null,
  }).consent;
}

/** Shared full-content Source item admission for Reader document checks and Note links. */
export async function readableSourceItemsForDocument(db: Queryable, identity: SpaceUserIdentity, ids: string[], options?: DocumentGateOptions) {
  if (!ids.length) return [];
  const { rows } = await db.query<{
    id: string; title: string; project_id: string | null; connection_id: string | null; visibility: string; access_level: string;
    connection: ReaderConnectionConsentRow | null; subscribed: boolean; space_admin: boolean;
  }>(
    `SELECT i.id, i.title, i.project_id, i.connection_id, i.visibility, i.access_level,
            CASE WHEN c.id IS NOT NULL THEN jsonb_build_object('id', c.id, 'project_id', c.project_id,
              'consent_json', c.consent_json, 'policy_json', c.policy_json, 'owner_user_id', c.owner_user_id) END AS connection,
            (${sourceConnectionLiveSubscriberClause("c", "$3")}
             OR ${sourceConnectionDeliveredToReaderClause("c", "$3", "date_trunc('milliseconds', i.first_seen_at)")}) AS subscribed,
            EXISTS (SELECT 1 FROM space_memberships sm WHERE sm.space_id=$1 AND sm.user_id=$3
              AND sm.status='active' AND sm.role IN ('owner','admin')) AS space_admin
       FROM source_items i
       LEFT JOIN source_connections c ON c.space_id=i.space_id AND c.id=i.connection_id
         AND c.status<>'archived' AND c.deleted_at IS NULL
      WHERE i.space_id=$1 AND i.id=ANY($2::varchar[]) AND i.deleted_at IS NULL AND ${fullContentSql("source_item", "i", "$3", options)}`,
    [identity.spaceId, ids, identity.userId],
  );
  return rows.filter(row => {
    if (!row.connection_id) return true;
    if (!row.connection) return false;
    const consent = readerConnectionConsent(identity.spaceId, row.connection);
    return consent.owner_user_id === identity.userId || row.subscribed ||
      consent.allowed_reader_user_ids.includes(identity.userId) || (options?.includeOversight !== false && consent.allow_space_admins && row.space_admin);
  });
}

/**
 * The Reader's connection gate for content the connection delivered at
 * `deliveredAt` (an item's first sighting, or a connection-only snapshot's
 * capture): its owner or a named reader, a live subscriber of a live channel,
 * someone it was delivered to inside a subscription window (historical
 * eligibility), or a Space owner/admin when the consent allows them. The
 * subscriber branches hold only while the connection itself still admits
 * the reader.
 */
export async function enforceConnectionReadConsent(
  db: Queryable,
  identity: SpaceUserIdentity,
  connectionId: string,
  deliveredAt: string,
  options?: DocumentGateOptions,
): Promise<void> {
  const conn = await db.query<{
    project_id: string | null; consent_json: unknown; policy_json: unknown; owner_user_id: string;
    status: string; deleted_at: unknown;
  }>(
    `SELECT project_id, consent_json, policy_json, owner_user_id, status, deleted_at
       FROM source_connections WHERE space_id = $1 AND id = $2`,
    [identity.spaceId, connectionId],
  );
  // A missing row (hard-deleted or wrong space) is fail-closed, and so is a
  // withdrawn one: an archived or soft-deleted connection admits nobody — not
  // its subscribers, its consent-listed readers or Space admins, nor its owner
  // — exactly as the shared Source item gate decides.
  if (!conn.rows[0] || conn.rows[0].status === "archived" || conn.rows[0].deleted_at) {
    throw new HttpError(404, "Not found");
  }
  const consent = readerConnectionConsent(identity.spaceId, { ...conn.rows[0], id: connectionId });
  // The owner reads directly while the connection is live, as the shared
  // Source item gate decides (`sourceItemConnectionGateClause`).
  if (identity.userId === consent.owner_user_id) return;
  const subscriber = await db.query(
    `SELECT 1
       FROM source_connections reader_connection
      WHERE reader_connection.space_id = $1 AND reader_connection.id = $2
        AND (
          ${sourceConnectionLiveSubscriberClause("reader_connection", "$3")}
          OR ${sourceConnectionDeliveredToReaderClause("reader_connection", "$3", "$4::timestamptz")}
        )`,
    [identity.spaceId, connectionId, identity.userId, deliveredAt],
  );
  if (subscriber.rows[0]) return;
  if (consent.allowed_reader_user_ids.includes(identity.userId)) return;
  if (consent.allow_space_admins && options?.includeOversight !== false) {
    const roleRow = await db.query<{ role: string }>(
      `SELECT role FROM space_memberships WHERE user_id = $1 AND space_id = $2 AND status = 'active' LIMIT 1`,
      [identity.userId, identity.spaceId],
    );
    if (isSpaceOwnerOrAdmin(roleRow.rows[0]?.role)) return;
  }
  throw new HttpError(404, "Not found");
}

export async function enforceSourceItemReadConsent({ db, identity, item }: ConsentCheckInput, options?: DocumentGateOptions): Promise<void> {
  if (item.space_id !== identity.spaceId) throw new HttpError(404, "Not found");
  if (item.connection_id) {
    await enforceConnectionReadConsent(db, identity, item.connection_id, isoTimestamp(item.first_seen_at), options);
    return;
  }
  // Unconnected saves already passed the canonical item/Project content gate.
  // Creation provenance is not an additional reader ACL.
}

function persistedVisibility(value: string): "private" | "space_shared" | "selected_users" {
  if (value === "private" || value === "space_shared" || value === "selected_users") return value;
  throw new Error(`Invalid persisted Reader visibility: ${value}`);
}

// ── Document read gate (lightweight, no file I/O) ────────────────────────────

interface DocumentAccessContext {
  projectId: string | null;
  visibility: "private" | "space_shared" | "selected_users";
  accessLevel: "full" | "summary";
}

function persistedAccessLevel(value: string): "full" | "summary" {
  if (value === "full" || value === "summary") return value;
  throw new Error(`Invalid persisted Reader access level: ${value}`);
}

export async function assertDocumentReadable(
  db: Queryable,
  identity: SpaceUserIdentity,
  documentType: string,
  documentId: string,
  /** For Source items and their versions. */
  options?: DocumentGateOptions,
): Promise<DocumentAccessContext> {
  if (documentType === "source_item") {
    const [item] = await readableSourceItemsForDocument(db, identity, [documentId], options);
    if (!item) throw new HttpError(404, "Document not found");
    return {
      projectId: item.project_id,
      visibility: persistedVisibility(item.visibility),
      accessLevel: persistedAccessLevel(item.access_level),
    };
  }
  if (documentType === "source_snapshot") {
    if ((await contentRowDecision(db, identity, "source_snapshot", documentId, options)) !== "full") {
      throw new HttpError(404, "Document not found");
    }
    const r = await db.query<{ project_id: string | null; visibility: string; access_level: string; source_item_id: string | null; connection_id: string | null; artifact_id: string | null; captured_at: unknown }>(
      `SELECT project_id, visibility, access_level, source_item_id, connection_id, artifact_id, captured_at FROM source_snapshots WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, documentId],
    );
    if (!r.rows[0]) throw new HttpError(404, "Document not found");
    if (r.rows[0].source_item_id) {
      const itemR = await db.query<SourceItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM source_items WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [identity.spaceId, r.rows[0].source_item_id],
      );
      if (itemR.rows[0]) {
        await enforceSourceItemReadConsent({ db, identity, item: itemR.rows[0] }, options);
      } else if (r.rows[0].connection_id) {
        // Item soft-deleted: fall back to connection gate so access is not silently opened.
        await enforceConnectionReadConsent(db, identity, r.rows[0].connection_id, isoTimestamp(r.rows[0].captured_at), options);
      } else {
        // Source item referenced but no longer exists and no connection fallback: fail closed.
        throw new HttpError(404, "Not found");
      }
    } else if (r.rows[0].connection_id) {
      // Connection-only snapshot: enforce the connection's own consent gate.
      await enforceConnectionReadConsent(db, identity, r.rows[0].connection_id, isoTimestamp(r.rows[0].captured_at), options);
    }
    // Snapshot content comes from its artifact; verify the caller can read it.
    // This mirrors resolveSourceSnapshot so annotation gate matches document gate.
    if (r.rows[0].artifact_id) {
      await assertArtifactReadable(db, identity, r.rows[0].artifact_id, "Not found", undefined, options);
    }
    return {
      projectId: r.rows[0].project_id,
      visibility: persistedVisibility(r.rows[0].visibility),
      accessLevel: persistedAccessLevel(r.rows[0].access_level),
    };
  }
  if (documentType === "research_report") {
    const r = await db.query<{ project_id: string;operation_id:string }>(
      `SELECT project_id,operation_id FROM project_research_reports WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, documentId],
    );
    if (!r.rows[0] || !(await canAccessProject(db, identity.spaceId, r.rows[0].project_id, identity.userId))) {
      throw new HttpError(404, "Document not found");
    }
    await assertResearchReportCallReadable(db,identity,r.rows[0].project_id,r.rows[0].operation_id);
    return { projectId: r.rows[0].project_id, visibility: "space_shared", accessLevel: "full" };
  }
  if (documentType === "research_notebook") {
    if ((await contentRowDecision(db, identity, "space_object", documentId)) !== "full") {
      throw new HttpError(404, "Document not found");
    }
    const r = await db.query<{ project_id: string | null; visibility: string; access_level: string }>(
      `SELECT so.primary_project_id AS project_id, so.visibility, so.access_level FROM notes n JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id WHERE n.space_id=$1 AND n.object_id=$2`,
      [identity.spaceId, documentId],
    );
    if (!r.rows[0]?.project_id || !(await canAccessProject(db, identity.spaceId, r.rows[0].project_id, identity.userId))) throw new HttpError(404, "Document not found");
    // The document resolver's Source-lineage gate: annotations (quote, anchor),
    // comments and positions quote and point into the same Note body.
    if (!(await sourceLineageReadable(db, identity.spaceId, "note", [documentId], { viewerUserId: identity.userId }))) throw new HttpError(404, "Document not found");
    return {
      projectId: r.rows[0].project_id,
      visibility: persistedVisibility(r.rows[0].visibility),
      accessLevel: persistedAccessLevel(r.rows[0].access_level),
    };
  }
  if (documentType === "file_version") {
    const version = await readableFileVersion(db, identity, documentId);
    return { projectId: version.project_id, visibility: persistedVisibility(versionVisibility(version)), accessLevel: "full" };
  }
  throw unsupportedDocument(documentType);
}

const unsupportedDocument = (documentType: string) => new HttpError(400, `Unsupported document type: ${documentType}`);

/** The gate of what works on a document's text. A PDF has routes of its own. */
export async function assertTextDocumentReadable(...args: Parameters<typeof assertDocumentReadable>): Promise<DocumentAccessContext> {
  if (args[2] === "file_version") throw unsupportedDocument(args[2]);
  return assertDocumentReadable(...args);
}
