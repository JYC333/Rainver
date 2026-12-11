import { JobEffectLeaseLost, performJobEffect } from '../jobs/effectAuthority.js';
import { lockReaderWriteTarget } from './writeAuthority.js';
import {assertResearchArtifactReadable,assertResearchReportCallReadable} from '../projectResearch/reportAccess.js';
import {researchArtifactOriginSql} from "../projectResearch/researchArtifactAccess.js";
import {releaseGatedArtifactType,retrievalArtifactWithheld} from '../retrieval/artifactRelease.js';
import { sourceLineageReadable } from "../retrieval/sourcePolicy.js";
import {SourceMaterialContentUnavailableReasonSchema,type SourceMaterialContentUnavailableReason,SourceMaterialReadingInfoSchema,type SourceMaterialReadingInfo} from '@rainver/protocol';
import { readingVersionCurrentSql } from '../sources/readingIdentity.js';
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { readHandleBounded } from "@rainver/folder-read";
import { resolve } from "node:path";
import type { ServerConfig } from "../../config.js";
import { isOperationTransaction } from "../../db/operationTransaction.js";
import { HttpError, dateIso, objectValue, optionalString, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { normalizeSourceConnectionReadGovernance, enforceSourceDerivedImportTarget } from "../sources/sourceConsent.js";
import type { SourceConnectionRow, SourceItemRow } from "../sources/sourceRepositoryRows.js";
import { ITEM_COLUMNS } from "../sources/sourceRepositoryRows.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { sourceConnectionDeliveredToReaderClause, sourceConnectionLiveSubscriberClause, sourceConnectionReaderConsentClause, sourceDerivedArtifactReadableClause } from "../sources/sourceItemAccess.js";
import { contentAccessLevelSql, contentReadSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { bodyWithheld, type WithAccessLevel } from "../access/contentAccessTypes.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { inheritContentAccessGrants } from "../access/contentAccessInheritance.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import { canAccessProject } from "../memory/projectAccess.js";
import { parseStructuredReaderContent, readerNodeText, type ReaderPmDoc, type ReaderPmNode } from "../sources/contentParsing.js";
import { upsertCanonicalEvidence } from "../sources/evidenceIdentity.js";
import { annotationBodyProof } from "../retrieval/objectSourceConnections.js";
import { normalizeReaderText, quoteAtRange } from "./annotationQuote.js";
export { normalizeReaderText, quoteAtRange } from "./annotationQuote.js";

/** Match the Reader selection's textBetween(from, to, "\n") projection.
 * The extraction plain text formats tables with pipes and block gaps with
 * blank lines. Neither is present in a selection of the rendered document.
 */
export function readerOriginalContainsSelection(raw: string, selection: string): boolean {
  const original = parseStructuredReaderContent(raw);
  if (!original || original.extraction_method === "agent_provided_v1" || !selection.trim()) return false;
  const blocks: string[] = [];
  const visit = (node: ReaderPmNode) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock") {
      blocks.push(readerNodeText(node));
    } else {
      node.content?.forEach(visit);
    }
  };
  original.content_json.content.forEach(visit);
  return blocks.join("\n").includes(selection);
}

function plainTextToPmDoc(text: string | null | undefined): ReaderPmDoc {
  const trimmed = text?.trim();
  if (!trimmed) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  const paragraphs = trimmed.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return {
    type: "doc",
    content: paragraphs.map((p) => ({
      type: "paragraph",
      content: [{ type: "text", text: p }],
    })),
  };
}

/** JSON with object keys sorted, so equal trees hash equally however they were built. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sourceAgentUnavailableReason(item:SourceItemRow):SourceMaterialContentUnavailableReason|null{
 const m=item.metadata_json as Record<string,unknown>|null;
 if(m?.result_provenance!=='agent_provided_unverified')return null;
 const reason=SourceMaterialContentUnavailableReasonSchema.safeParse(m.reading_unavailable_reason);
 return reason.success?reason.data:item.retention_policy==='metadata_only'?'policy_restricted':'not_read';
}
function readerContentRole(metadata:Record<string,unknown>):'original'|'analysis'|'legacy_analysis'|'unknown'{
 if(metadata.reading_role==='analysis')return 'analysis';
 if(['structured_html_v1','markdown_v1','plain_text_v1','pdf_text_v1'].includes(String(metadata.extraction_method)))return 'original';
 return metadata.extraction_method==='agent_provided_v1'?'legacy_analysis':'unknown';
}
function sourceReadingInfo(item:SourceItemRow):SourceMaterialReadingInfo|null{
 const m=item.metadata_json as Record<string,unknown>|null;
 if(!m)return null;
 const info=SourceMaterialReadingInfoSchema.safeParse({kind:m.reading_content_kind,format:m.reading_content_format,...(m.reading_content_syntax==='plain'||m.reading_content_syntax==='markdown'?{syntax:m.reading_content_syntax}:{}),sources:m.reading_sources,method:m.reading_method});
 return info.success?info.data:null;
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

const fullContentSql = (type: string, alias: string, userExpr: string) =>
  `${contentReadSql(type, alias, userExpr)}
    AND ${contentAccessLevelSql({ definition: contentResourceDefinition(type)!, alias, userExpr })} = 'full'`;

function artifactReaderAccessSql(alias: string, user: string) {
  return `${fullContentSql("artifact", alias, user)}
    AND ${roomRunReadAccessSql(`${alias}.run_id`, `${alias}.space_id`, user)}
    AND ${sourceDerivedArtifactReadableClause(alias, user, true)}`;
}

/** Batch ordinary Artifact admission. Run dynamic dependency gates only for
 * candidates that have a research origin or a release-gated Artifact type. */
export async function readableArtifactCitationTitles(db: Queryable, identity: SpaceUserIdentity, ids: string[]) {
  const titles = new Map<string, () => Promise<string | undefined>>();
  if (!ids.length) return titles;
  const { rows } = await db.query<Pick<ArtifactTextRow, "id" | "title" | "artifact_type" | "metadata_json"> & { research_bound: boolean }>(
    `SELECT a.id, a.title, a.artifact_type, a.metadata_json,
            EXISTS (SELECT 1 FROM project_operations op WHERE op.research_call_json IS NOT NULL
              AND ${researchArtifactOriginSql("a", "op")}) AS research_bound
       FROM artifacts a
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) AND ${artifactReaderAccessSql("a", "$3")}`,
    [identity.spaceId, ids, identity.userId],
  );
  for (const row of rows) {
    let result: Promise<string | undefined> | undefined;
    titles.set(row.id, () => result ??= (async () => {
      try {
        if (row.research_bound) await assertResearchArtifactReadable(db, identity, row.id);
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

async function loadVisibleArtifactForReader(
  db: Queryable,
  spaceId: string,
  userId: string,
  artifactId: string,
  auditReason: string | null = "reader artifact read",
): Promise<ArtifactTextRow | null> {
  const result = await db.query<ArtifactTextRow>(
    `SELECT a.id, a.space_id, a.artifact_type, a.title, a.content, a.storage_path, a.mime_type, a.visibility, a.owner_user_id, a.metadata_json
       FROM artifacts a
      WHERE a.id = $1 AND a.space_id = $2
        AND ${artifactReaderAccessSql("a", "$3")}`,
    [artifactId, spaceId, userId],
  );
  if(result.rows[0])await assertResearchArtifactReadable(db,{spaceId,userId},artifactId);
  if(result.rows[0]&&await retrievalArtifactWithheld(db,{spaceId,userId},result.rows[0],auditReason))return null;
  return result.rows[0] ?? null;
}

export async function assertArtifactReadable(
  db: Queryable,
  identity: SpaceUserIdentity,
  artifactId: string,
  notFoundMessage: string,
  auditReason?: string | null,
): Promise<void> {
  const artifact = await loadVisibleArtifactForReader(db, identity.spaceId, identity.userId, artifactId, auditReason);
  if (!artifact) throw new HttpError(404, notFoundMessage);
}

interface ArtifactReaderContent {
  text: string;
  title: string;
  contentJson?: ReaderPmDoc;
  imagePolicy?: "remote_reference" | "none";
  /**
   * For Agent-provided text (`agent_provided_v1`): the syntax the Agent declared
   * for this version, from the version's own artifact metadata — `undeclared`
   * (older submissions) or `plain` mean the text was kept literally, so `text`
   * is exactly what the Agent submitted. Never derived from the text itself.
   * Absent for any other version.
   */
  agentTextSyntax?: "undeclared" | "plain" | "markdown";
  /** The version's own metadata (kind, format and sources of Agent text are recorded here). */
  metadata: Record<string, unknown>;
}

async function readArtifactForReader(
  db: Queryable,
  config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">,
  spaceId: string,
  userId: string,
  artifactId: string,
  files?: ReaderFilePreparation,
  /** The snapshot whose body this Artifact is, if any: with the Artifact, the version a file read is judged for. */
  snapshotId: string | null = null,
): Promise<ArtifactReaderContent | null> {
  const row = await loadVisibleArtifactForReader(db, spaceId, userId, artifactId);
  if (!row) return null;

  if (row.mime_type !== "application/json") return null;

  const raw = row.content
    ? row.content
    : row.storage_path
      ? await (files ? files.body(config, row.storage_path, { artifactId, snapshotId }) : safeReadTextFile(config, row.storage_path))
      : null;
  if (raw === null) return null;

  const structured = parseStructuredReaderContent(raw);
  if (structured) {
    // The file whose text this version shows (none for an inline body).
    if (!row.content && row.storage_path) files?.shown(row.storage_path, { artifactId, snapshotId });
    return {
      text: structured.plain_text,
      title: structured.title ?? row.title,
      contentJson: structured.content_json,
      imagePolicy: structured.image_policy,
      ...(structured.extraction_method === "agent_provided_v1"
        ? { agentTextSyntax: row.metadata_json?.reading_content_syntax === "markdown" ? "markdown" as const : row.metadata_json?.reading_content_syntax === "plain" ? "plain" as const : "undeclared" as const }
        : {}),
      metadata: row.metadata_json ?? {},
    };
  }
  return null;
}

async function safeReadTextFile(
  config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">,
  storagePath: string,
): Promise<string | null> {
  if (storagePath.startsWith("/") || storagePath.includes("\0")) return null;
  const root = resolve(config.artifactStorageRoot);
  const sandboxRoot = resolve(config.sandboxRoot);
  const candidate = resolve(root, storagePath);
  if (!candidate.startsWith(root + "/") && candidate !== root) return null;
  if (candidate.startsWith(sandboxRoot + "/") || candidate === sandboxRoot) return null;
  return performJobEffect(() => readBoundedTextFile(candidate)).catch(error => { if(error instanceof JobEffectLeaseLost)throw error;return null; });
}

/**
 * The most a Reader body file may hold. Above the largest structured content
 * extraction writes (its downloads are capped at 100 MiB of source, and the
 * stored JSON is text from that); a larger file is treated as unreadable
 * rather than buffered whole.
 */
export const READER_BODY_FILE_MAX_BYTES = 64 * 1024 * 1024;

/** One open handle, its type checked on that handle, and a bounded read of it. */
async function readBoundedTextFile(path: string): Promise<string | null> {
  const file = await open(path, "r");
  try {
    if (!(await file.stat()).isFile()) return null;
    return (await readHandleBounded(file, READER_BODY_FILE_MAX_BYTES))?.toString("utf8") ?? null;
  } finally {
    await file.close();
  }
}

/** A sealed preparation was asked for a body pointer it never captured: the
 * document's body changed after preparation. Still a 409 for writers whose
 * contract is a conflict (range CAS); a position write maps it to
 * `not_accepted` after its current access and claim checks. */
export class ReaderPreparationStale extends HttpError {constructor(){super(409,'Reader body changed during preparation');this.name='ReaderPreparationStale';}}
/** The body version a file would be read for: its Artifact and, for a snapshot's body, that snapshot. */
export interface ReaderBodyCandidate { artifactId: string; snapshotId: string | null }
/** One version's file: its Artifact, the snapshot it is the body of (if any) and its path. Two versions naming one path
 * are two entries, each judged and read for itself. */
const bodyKey = (path: string, candidate: ReaderBodyCandidate): string => JSON.stringify([candidate.artifactId, candidate.snapshotId, path]);
/** Request-local FS preparation. Capture outside a transaction, then seal.
 * Settlement can resolve current DB pointers but cannot read another file.
 * What it captured, gave or refused is bound to the version it was read or refused for (`bodyKey`), never to the path
 * alone: a version it did not prepare is `ReaderPreparationStale` once sealed, though another version's file sits at
 * the same path. */
export class ReaderFilePreparation {
  private readonly values = new Map<string,string|null>();
  /** Versions `admit` refused while preparing: their files never read, given to no read settled on them. */
  private readonly refused = new Set<string>();
  private sealed = false;
  private unreadable = false;
  /** A read settled on it asked for a body version it never captured (`inlineReaderDocument`): the body moved since. */
  stale = false;
  /**
   * `stopAtUnreadable`: once a file cannot be read, none after it is (a model read withholds the document then).
   * `admit`: whether the version a file would be read for may be read for this preparation's recipient, judged before
   * any file of it is opened; a refused version's file is never read and stops the preparation as an unreadable one.
   */
  constructor(private readonly options:{stopAtUnreadable?:boolean;admit?:(candidate:ReaderBodyCandidate)=>Promise<boolean>}={}){}
  seal():void { this.sealed=true; }
  /** The file a resolved version's body is kept in (`readArtifactForReader`), read only once `admit` let that version through. */
  async body(config:Pick<ServerConfig,'artifactStorageRoot'|'sandboxRoot'>,path:string,candidate:ReaderBodyCandidate):Promise<string|null> {
    const key=bodyKey(path,candidate);
    if(this.refused.has(key))return null;
    if(this.values.has(key))return this.values.get(key)!;
    // A version the sealed preparation never captured: the body moved since it was prepared.
    if(this.sealed)throw new ReaderPreparationStale();
    // Once a version was refused or its file unreadable, no later version is judged or read for this preparation.
    if(this.unreadable&&this.options.stopAtUnreadable)return null;
    if(this.options.admit&&!(await this.options.admit(candidate))){this.refused.add(key);this.unreadable=true;return null;}
    const value=await this.read(config,path);this.values.set(key,value);
    if(value===null)this.unreadable=true;
    return value;
  }
  /** One file's text, read now (`safeReadTextFile`); `body` keeps it for the version it was read for. */
  async read(config:Pick<ServerConfig,'artifactStorageRoot'|'sandboxRoot'>,path:string):Promise<string|null> {
    if(this.sealed)throw new ReaderPreparationStale();
    return safeReadTextFile(config,path);
  }
  /** The file whose parsed text the resolved version shows (`readArtifactForReader`). */
  shown(_path:string,_candidate:ReaderBodyCandidate):void {}
}
/** A direct caller on the pool may prepare here (before any transaction).
 * Inside a transaction a writer must receive its sealed preparation: no
 * file is ever read while a transaction is open. */
export async function readerFilesOutsideTransaction(db:Queryable,config:ServerConfig,identity:SpaceUserIdentity,type:string,id:string,files?:ReaderFilePreparation):Promise<ReaderFilePreparation>{
  if(files)return files;
  const pool=db as Queryable&{connect?:unknown;release?:unknown};
  if(isOperationTransaction(db)||typeof pool.release==='function'||typeof pool.connect!=='function')throw new Error('Reader body preparation must run outside a transaction');
  return prepareReaderFiles(db,config,identity,type,id);
}
/** `unresolved: "keep"`: a document that resolves to nothing still seals what was prepared (a model read's, whose row
 * then names the version it refused); otherwise it is a 404, as a writer's preparation always was. */
export async function prepareReaderFiles(db:Queryable,config:ServerConfig,identity:SpaceUserIdentity,type:string,id:string,options:ConstructorParameters<typeof ReaderFilePreparation>[0]={},{unresolved}:{unresolved?:'keep'}={}):Promise<ReaderFilePreparation> {
  const files=new ReaderFilePreparation(options);
  const doc=await new PgReaderRepository(db,config,files).getDocument(identity,type,id,{recordOpen:false});
  if(!doc&&unresolved!=='keep')throw new HttpError(404,'Document not found');
  files.seal();return files;
}

// ── Source snapshot row ───────────────────────────────────────────────────────

interface SourceSnapshotRow {
  id: string;
  space_id: string;
  project_id: string | null;
  source_item_id: string | null;
  connection_id: string | null;
  snapshot_type: string;
  artifact_id: string | null;
  content_hash: string | null;
  source_uri: string | null;
  captured_at: unknown;
}

// ── Reader document output ────────────────────────────────────────────────────

export interface ReaderDocumentOut {
  can_capture_excerpt?: boolean;
  reading_role?: "original"|"analysis"|"legacy_analysis"|"unknown";
  result_provenance?:'agent_provided_unverified'|null;
  reading_info?:SourceMaterialReadingInfo|null;
  content_unavailable_reason?:SourceMaterialContentUnavailableReason|null;
  /**
   * For a source item showing Agent-provided text: the syntax the Agent declared
   * for the version shown (`undeclared`, `plain` or `markdown`). Undeclared and
   * plain text is shown literally; a writer may ask for that version as Markdown.
   */
  agent_text_syntax?: "undeclared" | "plain" | "markdown";
  document_type: string;
  document_id: string;
  space_id: string;
  project_id: string | null;
  title: string;
  plain_text: string;
  /** Canonical form: trim → split on ≥2 newlines → trim paragraphs → join with ' '.
   *  All anchor text_range offsets, content_hash, and context windows must be
   *  computed from this field, not from plain_text. */
  normalized_text: string;
  content_hash: string;
  /** Version of the document's structure: a hash of its canonical content tree.
   *  `content_hash` alone cannot show that block positions moved (a re-parse can
   *  keep the text and change the tree); anchors record both. */
  structure_hash: string;
  /** Whether the document's own images may load inline; null where the document type has no stored policy. */
  image_policy: "remote_reference" | "none" | null;
  content_format: "tiptap_json";
  content_schema_version: 1;
  content_json: ReaderPmDoc;
  source_item_id: string | null;
  artifact_id: string | null;
  source_snapshot_id: string | null;
  raw_artifact_id: string | null;
  extracted_artifact_id: string | null;
  source_uri: string | null;
  content_state: string | null;
  retention_policy: string | null;
  can_annotate: true;
}

// ── Source consent check ──────────────────────────────────────────────────────

function isoTimestamp(value: unknown): string {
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
export async function readableSourceItemsForDocument(db: Queryable, identity: SpaceUserIdentity, ids: string[]) {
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
      WHERE i.space_id=$1 AND i.id=ANY($2::varchar[]) AND i.deleted_at IS NULL AND ${fullContentSql("source_item", "i", "$3")}`,
    [identity.spaceId, ids, identity.userId],
  );
  return rows.filter(row => {
    if (!row.connection_id) return true;
    if (!row.connection) return false;
    const consent = readerConnectionConsent(identity.spaceId, row.connection);
    return consent.owner_user_id === identity.userId || row.subscribed ||
      consent.allowed_reader_user_ids.includes(identity.userId) || (consent.allow_space_admins && row.space_admin);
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
async function enforceConnectionReadConsent(
  db: Queryable,
  identity: SpaceUserIdentity,
  connectionId: string,
  deliveredAt: string,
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
  if (consent.allow_space_admins) {
    const roleRow = await db.query<{ role: string }>(
      `SELECT role FROM space_memberships WHERE user_id = $1 AND space_id = $2 AND status = 'active' LIMIT 1`,
      [identity.userId, identity.spaceId],
    );
    if (isSpaceOwnerOrAdmin(roleRow.rows[0]?.role)) return;
  }
  throw new HttpError(404, "Not found");
}

async function enforceSourceItemReadConsent({ db, identity, item }: ConsentCheckInput): Promise<void> {
  if (item.space_id !== identity.spaceId) throw new HttpError(404, "Not found");
  if (item.connection_id) {
    await enforceConnectionReadConsent(db, identity, item.connection_id, isoTimestamp(item.first_seen_at));
    return;
  }
  // Unconnected saves already passed the canonical item/Project content gate.
  // Creation provenance is not an additional reader ACL.
}

/** Where a reader reached an item from; decides whether the read is interest evidence (B54). */
export type ReadOrigin = "library" | "serendipity" | "project";

async function markSourceItemOpened(
  db: Queryable,
  identity: SpaceUserIdentity,
  itemId: string,
  origin: ReadOrigin,
): Promise<void> {
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO source_item_user_states (
       id, space_id, source_item_id, user_id, library_status, read_status,
       first_opened_at, last_opened_at, read_origin, progress_json, created_at, updated_at, read_body_revision
     ) VALUES (
       $1, $2, $3, $4, 'new', 'skimmed',
       $5, $5, $6, '{}'::jsonb, $5, $5,
       (SELECT reading_body_revision FROM source_items WHERE space_id=$2::varchar(36) AND id=$3::varchar(36))
     )
     ON CONFLICT (space_id, source_item_id, user_id) DO UPDATE SET
       first_opened_at = COALESCE(source_item_user_states.first_opened_at, $5::timestamptz),
       last_opened_at = $5::timestamptz,
       read_status = CASE
         WHEN NOT (SELECT ${readingVersionCurrentSql('version_item', 'source_item_user_states')} FROM source_items version_item WHERE version_item.space_id=$2 AND version_item.id=$3) THEN 'skimmed'
         WHEN source_item_user_states.read_status = 'unread' THEN 'skimmed'
         ELSE source_item_user_states.read_status
       END,
       read_body_revision = EXCLUDED.read_body_revision,
       -- An open from the serendipity section never becomes evidence by
       -- itself; a later open the reader reached on their own does.
       read_origin = CASE
         WHEN $6 IN ('serendipity','project') THEN COALESCE(source_item_user_states.read_origin, $6)
         ELSE 'library'
       END,
       updated_at = $5`,
    [randomUUID(), identity.spaceId, itemId, identity.userId, now, origin],
  );
}

// ── Repository ────────────────────────────────────────────────────────────────

export class PgReaderRepository {
  constructor(
    private readonly db: Queryable,
    private readonly config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">,
    private readonly files?: ReaderFilePreparation,
  ) {}

  async getDocument(
    identity: SpaceUserIdentity,
    documentType: string,
    documentId: string,
    /** `recordOpen: false` reads the document without marking it opened (version checks). */
    options: { origin?: ReadOrigin; recordOpen?: boolean } = {},
  ): Promise<ReaderDocumentOut | null> {
    if (documentType === "source_item") {
      return this.resolveSourceItem(identity, documentId, options.origin ?? "library", options.recordOpen ?? true);
    }
    if (documentType === "source_snapshot") {
      return this.resolveSourceSnapshot(identity, documentId);
    }
    if (documentType === "research_report") {
      return this.resolveResearchReport(identity, documentId);
    }
    if (documentType === "research_notebook") {
      return this.resolveResearchNotebookSection(identity, documentId);
    }
    throw new HttpError(400, `Unsupported document type: ${documentType}`);
  }

  // ── source_item resolver ────────────────────────────────────────────────────

  /**
   * The extracted version the Reader shows for a source item: its current
   * extracted artifact, else its latest readable extracted snapshot (by
   * captured_at). Artifact and snapshot visibility are checked for the caller.
   * The Reader payload and actions on "the version shown" both use this, so
   * they name the same version.
   */
  private async visibleExtractedVersion(identity: SpaceUserIdentity, item: SourceItemRow): Promise<{ artifactId: string; snapshotId: string | null; content: ArtifactReaderContent } | null> {
    if (item.extracted_artifact_id) {
      const content = await readArtifactForReader(this.db, this.config, identity.spaceId, identity.userId, item.extracted_artifact_id, this.files);
      if (content) return { artifactId: item.extracted_artifact_id, snapshotId: null, content };
    }
    const snapResult = await this.db.query<SourceSnapshotRow>(
      `SELECT id, space_id, project_id, source_item_id, snapshot_type, artifact_id, content_hash, source_uri
         FROM source_snapshots
        WHERE space_id = $1 AND source_item_id = $2 AND snapshot_type = 'extracted' AND artifact_id IS NOT NULL
          AND ${contentReadSql("source_snapshot", "source_snapshots", "$3")}
        ORDER BY captured_at DESC, id DESC LIMIT 1`,
      [identity.spaceId, item.id, identity.userId],
    );
    const snap = snapResult.rows[0];
    if (snap?.artifact_id) {
      const content = await readArtifactForReader(this.db, this.config, identity.spaceId, identity.userId, snap.artifact_id, this.files, snap.id);
      if (content) return { artifactId: snap.artifact_id, snapshotId: snap.id, content };
    }
    return null;
  }

  /**
   * The version a source item's Reader shows, behind the same gates as reading
   * it (full content decision, Source read consent), without recording an open.
   * Null when no extracted version is shown (excerpt or nothing).
   */
  async shownSourceItemVersion(identity: SpaceUserIdentity, itemId: string): Promise<{ artifactId: string; snapshotId: string | null; content: ArtifactReaderContent } | null> {
    if ((await contentDecisionFromDb(this.db, identity, "source_item", itemId)) !== "full") return null;
    const item = (await this.db.query<SourceItemRow>(
      `SELECT ${ITEM_COLUMNS} FROM source_items WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [identity.spaceId, itemId],
    )).rows[0];
    if (!item) return null;
    await enforceSourceItemReadConsent({ db: this.db, identity, item });
    return this.visibleExtractedVersion(identity, item);
  }

  private async resolveSourceItem(
    identity: SpaceUserIdentity,
    itemId: string,
    origin: ReadOrigin,
    recordOpen = true,
  ): Promise<ReaderDocumentOut | null> {
    if ((await contentDecisionFromDb(this.db, identity, "source_item", itemId)) !== "full") return null;
    const result = await this.db.query<SourceItemRow>(
      `SELECT ${ITEM_COLUMNS} FROM source_items WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [identity.spaceId, itemId],
    );
    const item = result.rows[0];
    if (!item) return null;

    await enforceSourceItemReadConsent({ db: this.db, identity, item });
    if (recordOpen) await markSourceItemOpened(this.db, identity, itemId, origin);

    const version = await this.visibleExtractedVersion(identity, item);
    if (version) {
      return this.buildDocOut({
        documentType: "source_item",
        documentId: itemId,
        spaceId: identity.spaceId,
        projectId: item.project_id,
        title: item.title,
        plainText: version.content.text,
        contentJson: version.content.contentJson,
        imagePolicy: version.content.imagePolicy,
        sourceItemId: itemId,
        artifactId: version.artifactId,
        sourceSnapshotId: version.snapshotId,
        rawArtifactId: item.raw_artifact_id,
        extractedArtifactId: item.extracted_artifact_id,
        sourceUri: item.source_uri,
        contentState: item.content_state,
        retentionPolicy: item.retention_policy,
        agentReading:sourceReadingInfo(item),contentUnavailableReason:sourceAgentUnavailableReason(item),
        resultProvenance: (item.metadata_json as Record<string,unknown>|null)?.result_provenance==='agent_provided_unverified'?'agent_provided_unverified':null,
        agentTextSyntax: version.content.agentTextSyntax,
        readingRole: readerContentRole(version.content.metadata),
      });
    }

    // Priority 3: excerpt fallback
    if (item.excerpt) {
      return this.buildDocOut({
        documentType: "source_item",
        documentId: itemId,
        spaceId: identity.spaceId,
        projectId: item.project_id,
        title: item.title,
        plainText: item.excerpt,
        sourceItemId: itemId,
        artifactId: null,
        sourceSnapshotId: null,
        rawArtifactId: item.raw_artifact_id,
        extractedArtifactId: item.extracted_artifact_id,
        sourceUri: item.source_uri,
        contentState: item.content_state,
        retentionPolicy: item.retention_policy,
          agentReading:sourceReadingInfo(item),contentUnavailableReason:sourceAgentUnavailableReason(item),
          resultProvenance: (item.metadata_json as Record<string,unknown>|null)?.result_provenance==='agent_provided_unverified'?'agent_provided_unverified':null,
      });
    }

    if(item.source_uri&&item.content_state==='metadata_only')return this.buildDocOut({documentType:'source_item',documentId:itemId,spaceId:identity.spaceId,projectId:item.project_id,title:item.title,plainText:'',sourceItemId:itemId,artifactId:null,sourceSnapshotId:null,rawArtifactId:null,extractedArtifactId:null,sourceUri:item.source_uri,contentState:item.content_state,retentionPolicy:item.retention_policy,agentReading:sourceReadingInfo(item),contentUnavailableReason:sourceAgentUnavailableReason(item),resultProvenance:(item.metadata_json as Record<string,unknown>|null)?.result_provenance==='agent_provided_unverified'?'agent_provided_unverified':null});
    return null;
  }

  // ── source_snapshot resolver ────────────────────────────────────────────────

  private async resolveSourceSnapshot(
    identity: SpaceUserIdentity,
    snapshotId: string,
  ): Promise<ReaderDocumentOut | null> {
    if ((await contentDecisionFromDb(this.db, identity, "source_snapshot", snapshotId)) !== "full") return null;
    const result = await this.db.query<SourceSnapshotRow>(
      `SELECT id, space_id, project_id, source_item_id, connection_id, snapshot_type, artifact_id, content_hash, source_uri, captured_at
         FROM source_snapshots WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, snapshotId],
    );
    const snap = result.rows[0];
    if (!snap) return null;

    // Enforce source consent: source-item consent covers the connection gate;
    // connection-only snapshots are gated directly against the connection's consent_json.
    if (snap.source_item_id) {
      const itemResult = await this.db.query<SourceItemRow>(
        `SELECT ${ITEM_COLUMNS} FROM source_items WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
        [identity.spaceId, snap.source_item_id],
      );
      if (itemResult.rows[0]) {
        await enforceSourceItemReadConsent({ db: this.db, identity, item: itemResult.rows[0] });
      } else if (snap.connection_id) {
        // Item soft-deleted: fall back to connection gate rather than opening access.
        await enforceConnectionReadConsent(this.db, identity, snap.connection_id, isoTimestamp(snap.captured_at));
      } else {
        throw new HttpError(404, "Not found");
      }
    } else if (snap.connection_id) {
      await enforceConnectionReadConsent(this.db, identity, snap.connection_id, isoTimestamp(snap.captured_at));
    }

    if (!snap.artifact_id) return null;

    const text = await readArtifactForReader(this.db, this.config, identity.spaceId, identity.userId, snap.artifact_id, this.files, snapshotId);
    if (!text) return null;

    return this.buildDocOut({
      documentType: "source_snapshot",
      documentId: snapshotId,
      spaceId: identity.spaceId,
      projectId: snap.project_id,
      title: text.title,
      plainText: text.text,
      contentJson: text.contentJson,
      imagePolicy: text.imagePolicy,
      agentTextSyntax: text.agentTextSyntax,
      readingRole: readerContentRole(text.metadata),
      agentReading: sourceReadingInfo({ metadata_json: text.metadata } as SourceItemRow),
      resultProvenance: text.metadata.result_provenance === 'agent_provided_unverified' ? 'agent_provided_unverified' : null,
      sourceItemId: snap.source_item_id,
      artifactId: snap.artifact_id,
      sourceSnapshotId: snapshotId,
      rawArtifactId: null,
      extractedArtifactId: null,
      sourceUri: snap.source_uri,
      contentState: null,
      retentionPolicy: null,
    });
  }

  private async resolveResearchReport(
    identity: SpaceUserIdentity,
    reportId: string,
  ): Promise<ReaderDocumentOut | null> {
    const result = await this.db.query<{
      project_id: string;operation_id:string;
      research_question: string;
      reader_document_json: ReaderPmDoc;
      normalized_text: string;
      content_hash: string;
    }>(
      `SELECT project_id,operation_id, research_question, reader_document_json, normalized_text, content_hash
         FROM project_research_reports
        WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, reportId],
    );
    const report = result.rows[0];
    if (!report || !(await canAccessProject(this.db, identity.spaceId, report.project_id, identity.userId))) return null;
    await assertResearchReportCallReadable(this.db,identity,report.project_id,report.operation_id);
    return {
      document_type: "research_report",
      document_id: reportId,
      space_id: identity.spaceId,
      project_id: report.project_id,
      title: report.research_question,
      plain_text: report.normalized_text,
      normalized_text: report.normalized_text,
      content_hash: report.content_hash,
      structure_hash: sha256Hex(canonicalJson(report.reader_document_json)),
      image_policy: null,
      content_format: "tiptap_json",
      content_schema_version: 1,
      content_json: report.reader_document_json,
      source_item_id: null,
      artifact_id: null,
      source_snapshot_id: null,
      raw_artifact_id: null,
      extracted_artifact_id: null,
      source_uri: null,
      content_state: null,
      retention_policy: null,
      can_annotate: true,
    };
  }

  // A project's notebook notes are ordinary Notes (tagged with
  // primary_project_id); this resolver serves the "research_notebook"
  // Reader document type against that table.
  private async resolveResearchNotebookSection(identity: SpaceUserIdentity, noteId: string): Promise<ReaderDocumentOut | null> {
    // Same gate as `getNoteRow`: project membership is not a note-read grant.
    // Reader returns the body, so summary-level access is not enough.
    if ((await contentDecisionFromDb(this.db, identity, "space_object", noteId)) !== "full") return null;
    const result = await this.db.query<{ project_id: string | null; title: string; content_json: ReaderPmDoc; plain_text: string | null; content_hash: string | null }>(
      `SELECT so.primary_project_id AS project_id, so.title, n.content_json, n.plain_text, n.content_hash
         FROM notes n JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id
        WHERE n.space_id=$1 AND n.object_id=$2 AND n.status='active'`,
      [identity.spaceId, noteId],
    );
    const note = result.rows[0];
    if (!note?.project_id || !(await canAccessProject(this.db, identity.spaceId, note.project_id, identity.userId))) return null;
    // The Note's Source lineage answers for its body as in Knowledge's Note detail:
    // text derived from a Source the reader no longer reads is not shown here either.
    if (!(await sourceLineageReadable(this.db, identity.spaceId, "note", [noteId], { viewerUserId: identity.userId }))) return null;
    return { document_type: "research_notebook", document_id: noteId, space_id: identity.spaceId, project_id: note.project_id, title: `Research notebook · ${note.title}`,
      plain_text: note.plain_text ?? "", normalized_text: note.plain_text ?? "", content_hash: note.content_hash ?? "",
      structure_hash: sha256Hex(canonicalJson(note.content_json)), image_policy: null,
      content_format: "tiptap_json", content_schema_version: 1, content_json: note.content_json, source_item_id: null,
      artifact_id: null, source_snapshot_id: null, raw_artifact_id: null, extracted_artifact_id: null, source_uri: null,
      content_state: null, retention_policy: null, can_annotate: true };
  }

  // ── builder ─────────────────────────────────────────────────────────────────

  private buildDocOut(args: {
    documentType: string;
    documentId: string;
    spaceId: string;
    projectId: string | null;
    title: string;
    plainText: string;
    contentJson?: ReaderPmDoc;
    imagePolicy?: "remote_reference" | "none";
    sourceItemId: string | null;
    artifactId: string | null;
    sourceSnapshotId: string | null;
    rawArtifactId: string | null;
    extractedArtifactId: string | null;
    sourceUri: string | null;
    contentState: string | null;
    readingRole?: "original"|"analysis"|"legacy_analysis"|"unknown";
    resultProvenance?:'agent_provided_unverified'|null;
    agentReading?:SourceMaterialReadingInfo|null;
    agentTextSyntax?: "undeclared" | "plain" | "markdown";
    contentUnavailableReason?:SourceMaterialContentUnavailableReason|null;
    retentionPolicy: string | null;
  }): ReaderDocumentOut {
    const normalizedText = normalizeReaderText(args.plainText);
    const contentJson = args.contentJson ?? plainTextToPmDoc(args.plainText);
    const contentHash = sha256Hex(normalizedText);
    const structureHash = sha256Hex(canonicalJson(contentJson));
    return {
      document_type: args.documentType,
      document_id: args.documentId,
      space_id: args.spaceId,
      project_id: args.projectId,
      title: args.title,
      plain_text: args.plainText,
      normalized_text: normalizedText,
      content_hash: contentHash,
      structure_hash: structureHash,
      image_policy: args.imagePolicy ?? null,
      content_format: "tiptap_json",
      content_schema_version: 1,
      content_json: contentJson,
      source_item_id: args.sourceItemId,
      artifact_id: args.artifactId,
      source_snapshot_id: args.sourceSnapshotId,
      raw_artifact_id: args.rawArtifactId,
      extracted_artifact_id: args.extractedArtifactId,
      source_uri: args.sourceUri,
      content_state: args.contentState,
      retention_policy: args.retentionPolicy,
      ...(args.documentType === "source_item" && args.artifactId && args.artifactId === args.extractedArtifactId
        && !args.sourceSnapshotId && args.readingRole === "original" ? { can_capture_excerpt: true } : {}),
      ...(args.projectId&&args.readingRole?{reading_role:args.readingRole}:{}),
      result_provenance: args.resultProvenance??null,
      reading_info:args.agentReading??null,
      ...(args.agentTextSyntax ? { agent_text_syntax: args.agentTextSyntax } : {}),
      content_unavailable_reason:args.plainText?null:args.contentUnavailableReason??null,
      can_annotate: true,
    };
  }
}

// ── Annotation repository ─────────────────────────────────────────────────────

const ANNOTATION_TYPES = new Set(["highlight", "comment", "excerpt", "bookmark"]);
function persistedVisibility(value: string): "private" | "space_shared" | "selected_users" {
  if (value === "private" || value === "space_shared" || value === "selected_users") return value;
  throw new Error(`Invalid persisted Reader visibility: ${value}`);
}

interface ReaderAnnotationRow {
  id: string;
  space_id: string;
  project_id: string | null;
  document_type: string;
  document_id: string;
  annotation_type: string;
  quote_text: string;
  anchor_json: unknown;
  color: string | null;
  label: string | null;
  visibility: string;
  access_level: string;
  owner_user_id: string;
  status: string;
  anchor_state: string;
  created_by_user_id: string;
  created_at: unknown;
  updated_at: unknown;
}

const ANNOTATION_COLUMNS = `id, space_id, project_id, document_type, document_id,
  annotation_type, quote_text, anchor_json, color, label, visibility, access_level, status, anchor_state,
  created_by_user_id, owner_user_id, created_at, updated_at`;

/**
 * An annotation's comments are its body, and acting on it — commenting,
 * filing evidence or a proposal from it — builds on that body, so both need
 * `full` access. Writes answer as the person alone: Space oversight is a
 * read-only audit capability and never a route to write on someone else's
 * private margin (`architecture/SECURITY_AND_ACCESS_BOUNDARIES.md`).
 */
async function assertAnnotationReadable(
  db: Queryable,
  identity: SpaceUserIdentity,
  annotation: ReaderAnnotationRow,
  purpose: "read" | "write",
): Promise<void> {
  const decision = await contentDecisionFromDb(db, identity, "reader_annotation", annotation.id, {
    includeOversight: purpose === "read",
  });
  if (decision !== "full") throw new HttpError(404, "Not found");
}

const READER_ANNOTATION_ACCESS = contentResourceDefinition("reader_annotation")!;

/** The viewer's level on a listed annotation, which `annotationOut` honours. */
function annotationAccessLevelSql(alias: string, userExpr: string): string {
  return contentAccessLevelSql({ definition: READER_ANNOTATION_ACCESS, alias, userExpr });
}

interface ReaderAnnotationOut {
  id: string;
  space_id: string;
  project_id: string | null;
  document_type: string;
  document_id: string;
  annotation_type: string;
  quote_text: string;
  anchor_json: Record<string, unknown>;
  color: string | null;
  label: string | null;
  visibility: string;
  access_level: string;
  owner_user_id: string;
  status: string;
  anchor_state: string;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
}

/**
 * A `summary` viewer learns that an annotation exists, not what it marks:
 * the quote, its anchor context, and the label are withheld.
 */
function annotationOut(row: WithAccessLevel<ReaderAnnotationRow>): ReaderAnnotationOut {
  const withheld = bodyWithheld(row.effective_access_level);
  return {
    id: row.id,
    space_id: row.space_id,
    project_id: row.project_id,
    document_type: row.document_type,
    document_id: row.document_id,
    annotation_type: row.annotation_type,
    quote_text: withheld ? "" : row.quote_text,
    anchor_json: withheld ? {} : objectValue(row.anchor_json),
    color: row.color,
    label: withheld ? null : row.label,
    visibility: row.visibility,
    access_level: row.access_level,
    owner_user_id: row.owner_user_id,
    status: row.status,
    anchor_state: row.anchor_state,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

// ── Document gate helpers ─────────────────────────────────────────────────────

function annotationDocumentTarget(
  ann: ReaderAnnotationRow,
): { documentType: string; documentId: string } | null {
  return { documentType: ann.document_type, documentId: ann.document_id };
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

const ANNOTATION_VISIBILITY_RANK: Record<"private" | "space_shared" | "selected_users", number> = {
  private: 0,
  selected_users: 1,
  space_shared: 2,
};

function annotationVisibility(
  requested: string | null,
  documentVisibility: "private" | "space_shared" | "selected_users",
): "private" | "space_shared" | "selected_users" {
  if (requested === null) return "private";
  if (requested !== "private" && requested !== "space_shared" && requested !== "selected_users") {
    throw new HttpError(422, "visibility must be private, space_shared, or selected_users");
  }
  if (ANNOTATION_VISIBILITY_RANK[requested] > ANNOTATION_VISIBILITY_RANK[documentVisibility]) {
    throw new HttpError(422, "An annotation cannot be more widely visible than its document");
  }
  return requested;
}

export async function assertDocumentReadable(
  db: Queryable,
  identity: SpaceUserIdentity,
  documentType: string,
  documentId: string,
): Promise<DocumentAccessContext> {
  if (documentType === "source_item") {
    const [item] = await readableSourceItemsForDocument(db, identity, [documentId]);
    if (!item) throw new HttpError(404, "Document not found");
    return {
      projectId: item.project_id,
      visibility: persistedVisibility(item.visibility),
      accessLevel: persistedAccessLevel(item.access_level),
    };
  }
  if (documentType === "source_snapshot") {
    if ((await contentDecisionFromDb(db, identity, "source_snapshot", documentId)) !== "full") {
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
        await enforceSourceItemReadConsent({ db, identity, item: itemR.rows[0] });
      } else if (r.rows[0].connection_id) {
        // Item soft-deleted: fall back to connection gate so access is not silently opened.
        await enforceConnectionReadConsent(db, identity, r.rows[0].connection_id, isoTimestamp(r.rows[0].captured_at));
      } else {
        // Source item referenced but no longer exists and no connection fallback: fail closed.
        throw new HttpError(404, "Not found");
      }
    } else if (r.rows[0].connection_id) {
      // Connection-only snapshot: enforce the connection's own consent gate.
      await enforceConnectionReadConsent(db, identity, r.rows[0].connection_id, isoTimestamp(r.rows[0].captured_at));
    }
    // Snapshot content comes from its artifact; verify the caller can read it.
    // This mirrors resolveSourceSnapshot so annotation gate matches document gate.
    if (r.rows[0].artifact_id) {
      await assertArtifactReadable(db, identity, r.rows[0].artifact_id, "Not found");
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
    if ((await contentDecisionFromDb(db, identity, "space_object", documentId)) !== "full") {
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
  throw new HttpError(400, `Unsupported document type: ${documentType}`);
}

/** A body the Reader would read from a file: an annotation is written inside a transaction that never reads one. */
class ReaderBodyNotInline extends Error {}
/** Bodies stored inline only; any file-backed body stops the read (`ReaderBodyNotInline`) rather than being skipped. */
class InlineReaderBodies extends ReaderFilePreparation {
  override async read(): Promise<string | null> { throw new ReaderBodyNotInline(); }
}
const INLINE_ONLY = { artifactStorageRoot: "", sandboxRoot: "" } as const;

/**
 * A Reader document as the Reader would resolve it now from inline bodies alone — the same gates, parse and fallback
 * choice as `getDocument`, never reading a file and never marking it opened — for a read inside a transaction or one
 * that must leave no trace of the person's reading (the personal Assistant's model read and its card,
 * `reader.documents.get`). `inFile`: the version the Reader shows is a file-backed body, so what came back (a fallback
 * version or none) is not what the Reader shows; `candidate`: that version (its Artifact and snapshot), as this read
 * resolved it, whose file was not given.
 */
export async function inlineReaderDocument(
  db: Queryable, identity: SpaceUserIdentity, documentType: string, documentId: string, prepared?: ReaderFilePreparation,
): Promise<{ document: ReaderDocumentOut | null; inFile: boolean; candidate?: ReaderBodyCandidate; fileDigest?: string; title?: string }> {
  const probe = prepared ? new PreparedReaderBodies(prepared) : new InlineReaderBodyProbe();
  let document: ReaderDocumentOut | null;
  try {
    document = await new PgReaderRepository(db, INLINE_ONLY, probe).getDocument(identity, documentType, documentId, { recordOpen: false });
  } catch (error) {
    // A body version the preparation never captured (its pointer moved since, or another version now names the same
    // file): never read here (the caller may prepare and read again, `stale`). The version this snapshot resolved is
    // kept as `candidate`, so the read's row is judged for it as for a body it gave.
    if (prepared && error instanceof ReaderPreparationStale) {
      prepared.stale = true;
      return { document: null, inFile: true, ...(probe.missed && { candidate: probe.missed }) };
    }
    throw error;
  }
  const digest = probe instanceof PreparedReaderBodies ? probe.digest() : null;
  // A document whose shown body is kept in a file and that has nothing inline to fall back on: a Source item's own title,
  // which the Reader shows above any body; a Source snapshot's, its body Artifact's own title (the one the Reader shows
  // for a body that names none). A body file is reached only once the document's Reader gates (its full read, the
  // connection's read consent) and the Artifact's own visibility passed, so the title is read under them; nothing of
  // the body is.
  const title = !probe.inFile || document ? undefined
    : documentType === "source_item"
      ? (await db.query<{ title: string }>("SELECT title FROM source_items WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL",
        [identity.spaceId, documentId])).rows[0]?.title
      : documentType === "source_snapshot" && probe.missed?.snapshotId === documentId
        ? (await db.query<{ title: string }>("SELECT title FROM artifacts WHERE space_id=$1 AND id=$2",
          [identity.spaceId, probe.missed.artifactId])).rows[0]?.title
        : undefined;
  return { document, inFile: probe.inFile, ...(probe.missed && { candidate: probe.missed }), ...(digest && { fileDigest: digest }), ...(title !== undefined && { title }) };
}
/**
 * File-backed bodies from a sealed preparation alone (`prepareReaderFiles`, done outside any transaction): a version it
 * never captured — by its Artifact, snapshot and path (`bodyKey`), though another version's file sits at that path — is
 * `ReaderPreparationStale`, and one it could not read (missing, not a regular file, over the bound)
 * marks the document `inFile` — never its fallback version, which the Reader may not show the person. `digest`: the
 * texts it gave, so a version names the file's content and not only its row.
 */
class PreparedReaderBodies extends ReaderFilePreparation {
  inFile = false;
  missed?: ReaderBodyCandidate;
  private readonly given = new Map<string, string>();
  private shownBody: string | null = null;
  constructor(private readonly prepared: ReaderFilePreparation) { super(); }
  // A version the preparation refused (`admit`), could not read or never captured gives nothing; the first such version
  // is the one this read resolved (`missed`).
  override async body(config: Pick<ServerConfig, 'artifactStorageRoot' | 'sandboxRoot'>, path: string, candidate: ReaderBodyCandidate): Promise<string | null> {
    // Once the shown body's file could not be read the document is withheld whole: no later version is read for it.
    if (this.inFile) return null;
    let value: string | null;
    try { value = await this.prepared.body(config, path, candidate); } catch (error) {
      if (error instanceof ReaderPreparationStale) { this.inFile = true; this.missed = candidate; }
      throw error;
    }
    if (value === null) { this.inFile = true; this.missed = candidate; } else this.given.set(bodyKey(path, candidate), value);
    return value;
  }
  override shown(path: string, candidate: ReaderBodyCandidate): void { this.shownBody = bodyKey(path, candidate); }
  /** The text of the file the resolved version shows — never another file read on the way to it. */
  digest(): string | null {
    const text = this.shownBody === null ? undefined : this.given.get(this.shownBody);
    return text === undefined ? null : createHash("sha256").update(JSON.stringify([text]), "utf8").digest("hex");
  }
}
/** Notes a file-backed body instead of reading it, and gives none (`inlineReaderDocument`). */
class InlineReaderBodyProbe extends ReaderFilePreparation {
  inFile = false;
  missed?: ReaderBodyCandidate;
  override async body(_config: unknown, _path: string, candidate: ReaderBodyCandidate): Promise<string | null> {
    if (!this.inFile) { this.inFile = true; this.missed = candidate; }
    return null;
  }
}

/**
 * Checks a new Source item annotation on the body the Reader actually shows its writer now (`getDocument`: the same
 * visibility, parse and fallback choice — the extracted Artifact if it parses, else the latest readable extracted
 * snapshot whose Artifact parses, else the excerpt), never reading a file. The anchor is `verified` when the quote is
 * that body's normalized text at its range (`quoteAtRange`: a whole range inside the text, whitespace runs compared
 * collapsed as the Reader's selection sends them). The body version is proven only when, in addition, the writer's
 * claim (`document_version`) names exactly that version: otherwise — a file-backed body, a claim of another version, a
 * quote that is not that slice, no body at all — the annotation is kept with no proof, and its quote never reaches the
 * personal Assistant's model. Other document types keep the inline check and quote no Source item version.
 */
async function sourceItemQuoteCheck(
  db: Queryable, identity: SpaceUserIdentity, documentId: string, start: number, end: number, quote: string, claim: unknown,
): Promise<{ anchorState: "verified" | "unverified"; bodyVersion: ReturnType<typeof annotationBodyProof> | null }> {
  const none = { anchorState: "unverified" as const, bodyVersion: null };
  let document: ReaderDocumentOut | null;
  try {
    document = await new PgReaderRepository(db, INLINE_ONLY, new InlineReaderBodies()).getDocument(identity, "source_item", documentId, { recordOpen: false });
  } catch (error) {
    if (error instanceof ReaderBodyNotInline || error instanceof HttpError) return none;
    throw error;
  }
  if (!document || !quoteAtRange(document.normalized_text, { start, end }, quote)) return none;
  const claimed = claim && typeof claim === "object" && !Array.isArray(claim) ? claim as Record<string, unknown> : null;
  const proven = !!claimed && claimed.artifact_id === document.artifact_id && claimed.source_snapshot_id === document.source_snapshot_id;
  return { anchorState: "verified", bodyVersion: proven ? annotationBodyProof({ artifact_id: document.artifact_id, snapshot_id: document.source_snapshot_id }, quote) : null };
}

/**
 * The body version proof a range replacement writes: the replacement quote is the text, at its new range, of the
 * document just read and checked against both hashes (`quoteAtRange`). Anything else keeps the replacement and
 * records no proof.
 */
export function replacementBodyVersion(document: ReaderDocumentOut, range: { start: number; end: number }, quote: string) {
  if (document.document_type !== "source_item" || !quoteAtRange(document.normalized_text, range, quote)) return null;
  return annotationBodyProof({ artifact_id: document.artifact_id, snapshot_id: document.source_snapshot_id }, quote);
}

/**
 * Tries to verify that normalizedText.slice(start, end) === quoteText for a document
 * other than a Source item (`sourceItemQuoteCheck`), using only inline artifact content (no file I/O). Returns 'verified' on match, 'unverified'
 * if content is unavailable or the slice doesn't match.
 */
async function tryVerifyAnchorRange(
  db: Queryable,
  identity: SpaceUserIdentity,
  documentType: string,
  documentId: string,
  start: number,
  end: number,
  quoteText: string,
): Promise<"verified" | "unverified"> {
  try {
    let artifactId: string | null = null;
    let inlineText: string | null = null;

    if (documentType === "source_snapshot") {
      const r = await db.query<{ artifact_id: string | null }>(
        `SELECT artifact_id FROM source_snapshots WHERE space_id = $1 AND id = $2`,
        [identity.spaceId, documentId],
      );
      artifactId = r.rows[0]?.artifact_id ?? null;
    } else if (documentType === "research_report") {
      const r = await db.query<{ normalized_text: string }>(
        `SELECT normalized_text FROM project_research_reports WHERE space_id = $1 AND id = $2`,
        [identity.spaceId, documentId],
      );
      inlineText = r.rows[0]?.normalized_text ?? null;
    } else if (documentType === "research_notebook") {
      if ((await contentDecisionFromDb(db, identity, "space_object", documentId)) !== "full") return "unverified";
      const r = await db.query<{ plain_text: string | null }>(`SELECT plain_text FROM notes WHERE space_id=$1 AND object_id=$2`, [identity.spaceId, documentId]);
      inlineText = r.rows[0]?.plain_text ?? null;
    }

    if (artifactId && !inlineText) {
      const r = await db.query<{ content: string | null; mime_type: string | null }>(
        `SELECT content, mime_type FROM artifacts WHERE id = $1 AND space_id = $2`,
        [artifactId, identity.spaceId],
      );
      if (!r.rows[0]?.content) return "unverified";
      const mimeType = r.rows[0].mime_type;
      if (mimeType !== "application/json") return "unverified";
      const structured = parseStructuredReaderContent(r.rows[0].content);
      if (!structured) return "unverified";
      inlineText = structured.plain_text;
    }

    if (!inlineText) return "unverified";
    // JS string indexing is UTF-16 code units, matching the anchor text_range.unit='utf16' contract.
    return quoteAtRange(normalizeReaderText(inlineText), { start, end }, quoteText) ? "verified" : "unverified";
  } catch {
    return "unverified";
  }
}

export class PgAnnotationRepository {
  constructor(
    private readonly db: Queryable,
  ) {}

  async listAnnotations(
    identity: SpaceUserIdentity,
    documentType: string,
    documentId: string,
  ): Promise<ReaderAnnotationOut[]> {
    // Verify caller can read the underlying document before returning any annotations.
    await assertDocumentReadable(this.db, identity, documentType, documentId);

    const result = await this.db.query<WithAccessLevel<ReaderAnnotationRow>>(
      `SELECT ${ANNOTATION_COLUMNS}, ${annotationAccessLevelSql("ra", "$4")} AS effective_access_level
         FROM reader_annotations ra
        WHERE space_id = $1
          AND document_type = $2
          AND document_id = $3
          AND status = 'active'
          AND ${contentReadSql("reader_annotation", "ra", "$4")}
        ORDER BY created_at ASC`,
      [identity.spaceId, documentType, documentId, identity.userId],
    );
    return result.rows.map(annotationOut);
  }

  async createAnnotation(identity: SpaceUserIdentity, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      return new PgAnnotationRepository(tx).createAnnotationInTransaction(identity, body);
    });
  }

  private async createAnnotationInTransaction(
    identity: SpaceUserIdentity,
    body: Record<string, unknown>,
  ): Promise<ReaderAnnotationOut> {
    const annotationType = optionalString(body.annotation_type);
    if (!annotationType || !ANNOTATION_TYPES.has(annotationType)) {
      throw new HttpError(422, "annotation_type must be one of: highlight, comment, excerpt, bookmark");
    }
    const quoteText = optionalString(body.quote_text);
    if (!quoteText) throw new HttpError(422, "quote_text is required");

    const anchor = body.anchor_json;
    if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
      throw new HttpError(422, "anchor_json must be an object");
    }
    const anchorObj = anchor as Record<string, unknown>;
    if (anchorObj.schema_version !== 1) {
      throw new HttpError(422, "anchor_json.schema_version must be 1");
    }
    if (anchorObj.quote_text !== quoteText) {
      throw new HttpError(422, "anchor_json.quote_text must match quote_text");
    }
    const textRange = anchorObj.text_range as Record<string, unknown> | null | undefined;
    if (!textRange || !Number.isInteger(textRange.start) || !Number.isInteger(textRange.end) || textRange.unit !== "utf16") {
      throw new HttpError(422, "anchor_json.text_range must include start, end (integers), and unit='utf16'");
    }
    const rangeStart = textRange.start as number;
    const rangeEnd = textRange.end as number;
    if (rangeStart < 0) throw new HttpError(422, "anchor_json.text_range.start must be >= 0");
    if (rangeEnd <= rangeStart) throw new HttpError(422, "anchor_json.text_range.end must be > start");

    if (anchorObj.before_context === undefined || anchorObj.after_context === undefined) {
      throw new HttpError(422, "anchor_json.before_context and after_context are required");
    }

    const documentType = optionalString(body.document_type);
    const documentId = optionalString(body.document_id);
    if (!documentType || !["source_item", "source_snapshot", "research_report", "research_notebook"].includes(documentType)) {
      throw new HttpError(422, "document_type must be source_item, source_snapshot, research_report, or research_notebook");
    }
    if (!documentId) throw new HttpError(422, "document_id is required");
    if (body.project_id !== undefined) {
      throw new HttpError(422, "Annotation Project scope is inherited from its document");
    }
    await lockReaderWriteTarget(this.db, identity, { document_type: documentType, document_id: documentId });
    const documentAccess = await assertDocumentReadable(this.db, identity, documentType, documentId);

    // Attempt lightweight text verification using inline artifact content only (no file I/O).
    // Falls through to 'unverified' if content is not stored inline or doesn't match.
    const { anchorState, bodyVersion } = documentType === "source_item"
      ? await sourceItemQuoteCheck(this.db, identity, documentId, rangeStart, rangeEnd, quoteText, body.document_version)
      : { anchorState: await tryVerifyAnchorRange(this.db, identity, documentType, documentId, rangeStart, rangeEnd, quoteText), bodyVersion: null };

    // ADR 0013 decision 3a: an annotation is personal marginalia. Its Project
    // scope is the document's, but its visibility defaults to `private` even on
    // a shared document. Sharing is opt-in and can never exceed the document's
    // own visibility, so an annotation cannot out-share what it annotates.
    const visibility = annotationVisibility(
      optionalString(body.visibility),
      documentAccess.visibility,
    );

    const color = optionalString(body.color);
    const label = optionalString(body.label);
    const now = new Date().toISOString();
    const id = randomUUID();

    // A selected_users annotation takes its readers from its document's
    // grants. A document type that is not a content resource (a research
    // report) has none to inherit, so the request is refused before the row
    // exists rather than written and then failed.
    const sourceResourceType = documentType === "research_notebook" ? "space_object" : documentType;
    if (visibility === "selected_users" && !contentResourceDefinition(sourceResourceType)) {
      throw new HttpError(422, `selected_users is not available on ${documentType} documents`);
    }

    return withQueryableTransaction(this.db, async (tx) => {
    const result = await tx.query<ReaderAnnotationRow>(
      `INSERT INTO reader_annotations (
         id, space_id, project_id, document_type, document_id,
         annotation_type, quote_text, anchor_json, color, label,
         visibility, access_level, status, anchor_state, created_by_user_id, owner_user_id, created_at, updated_at, body_version_json
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8::jsonb, $9, $10,
         $11, $12, 'active', $13, $14, $14, $15, $15, $16::jsonb
       ) RETURNING ${ANNOTATION_COLUMNS}`,
      [
        id, identity.spaceId, documentAccess.projectId, documentType, documentId,
        annotationType, quoteText, JSON.stringify(anchorObj), color, label,
        visibility, documentAccess.accessLevel, anchorState, identity.userId, now, bodyVersion && JSON.stringify(bodyVersion),
      ],
    );
    const annotation = result.rows[0]!;
    if (visibility === "selected_users") {
      await inheritContentAccessGrants(tx, {
        spaceId: identity.spaceId,
        sourceResourceType,
        sourceResourceId: documentId,
        targetResourceType: "reader_annotation",
        targetResourceId: annotation.id,
        inheritedAt: now,
      });
    }
    return annotationOut({ ...annotation, effective_access_level: "full" });
    });
  }

  async updateAnnotation(identity: SpaceUserIdentity, annotationId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { annotation_id: annotationId });
      return new PgAnnotationRepository(tx).updateAnnotationInTransaction(identity, annotationId, body);
    });
  }

  private async updateAnnotationInTransaction(
    identity: SpaceUserIdentity,
    annotationId: string,
    body: Record<string, unknown>,
  ): Promise<ReaderAnnotationOut> {
    const row = await this.getAnnotationRow(identity.spaceId, annotationId);
    if (!row) throw new HttpError(404, "Annotation not found");
    if (row.created_by_user_id !== identity.userId) throw new HttpError(404, "Not found");

    const sets: string[] = [];
    const params: unknown[] = [identity.spaceId, annotationId];
    if (body.visibility !== undefined || body.access_level !== undefined || body.grants !== undefined) {
      throw new HttpError(422, "Use the content-access API to update annotation permissions");
    }

    const color = optionalString(body.color);
    if (body.color !== undefined) { params.push(color); sets.push(`color = $${params.length}`); }

    const label = optionalString(body.label);
    if (body.label !== undefined) { params.push(label); sets.push(`label = $${params.length}`); }

    const status = optionalString(body.status);
    if (status !== null && status !== undefined) {
      if (status !== "active" && status !== "archived") throw new HttpError(422, "Invalid status");
      // Restoring (the Reader's Undo of a removal) brings the quote back into the
      // document, so it needs the document to be readable now, like creating it.
      if (status === "active" && row.status !== "active") {
        const target = annotationDocumentTarget(row);
        if (target) await assertDocumentReadable(this.db, identity, target.documentType, target.documentId);
      }
      params.push(status); sets.push(`status = $${params.length}`);
    }

    if (sets.length === 0) throw new HttpError(422, "No fields to update");

    params.push(new Date().toISOString());
    sets.push(`updated_at = $${params.length}`);

    const result = await this.db.query<ReaderAnnotationRow>(
      `UPDATE reader_annotations SET ${sets.join(", ")}
        WHERE space_id = $1 AND id = $2 RETURNING ${ANNOTATION_COLUMNS}`,
      params,
    );
    // Only the annotation's creator reaches this point.
    return annotationOut({ ...result.rows[0]!, effective_access_level: "full" });
  }

  async archiveAnnotation(identity: SpaceUserIdentity, annotationId: string) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { annotation_id: annotationId });
      return new PgAnnotationRepository(tx).archiveAnnotationInTransaction(identity, annotationId);
    });
  }

  private async archiveAnnotationInTransaction(
    identity: SpaceUserIdentity,
    annotationId: string,
  ): Promise<void> {
    const row = await this.getAnnotationRow(identity.spaceId, annotationId);
    if (!row) throw new HttpError(404, "Annotation not found");
    if (row.created_by_user_id !== identity.userId) throw new HttpError(404, "Not found");
    await this.db.query(
      `UPDATE reader_annotations SET status = 'archived', updated_at = $3 WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, annotationId, new Date().toISOString()],
    );
  }

  private async getAnnotationRow(spaceId: string, annotationId: string): Promise<ReaderAnnotationRow | null> {
    const result = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2`,
      [spaceId, annotationId],
    );
    return result.rows[0] ?? null;
  }
}

// ── Comment/Thread repository ─────────────────────────────────────────────────

interface ReaderCommentThreadRow {
  id: string;
  space_id: string;
  annotation_id: string;
  status: string;
  created_by_user_id: string;
  created_at: unknown;
  updated_at: unknown;
}

interface ReaderCommentRow {
  id: string;
  space_id: string;
  thread_id: string;
  body: string;
  status: string;
  created_by_user_id: string;
  created_at: unknown;
  updated_at: unknown;
}

interface ReaderCommentThreadOut {
  id: string;
  space_id: string;
  annotation_id: string;
  status: string;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
  comments: ReaderCommentOut[];
}

interface ReaderCommentOut {
  id: string;
  space_id: string;
  thread_id: string;
  body: string;
  status: string;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
}

const THREAD_COLUMNS = `id, space_id, annotation_id, status, created_by_user_id, created_at, updated_at`;
const COMMENT_COLUMNS = `id, space_id, thread_id, body, status, created_by_user_id, created_at, updated_at`;
const THREAD_STATUSES = new Set(["open", "resolved", "archived"]);

function threadOut(row: ReaderCommentThreadRow, comments: ReaderCommentOut[]): ReaderCommentThreadOut {
  return {
    id: row.id,
    space_id: row.space_id,
    annotation_id: row.annotation_id,
    status: row.status,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
    comments,
  };
}

function commentOut(row: ReaderCommentRow): ReaderCommentOut {
  return {
    id: row.id,
    space_id: row.space_id,
    thread_id: row.thread_id,
    body: row.body,
    status: row.status,
    created_by_user_id: row.created_by_user_id,
    created_at: dateIso(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateIso(row.updated_at) ?? new Date(0).toISOString(),
  };
}

export class PgCommentRepository {
  constructor(
    private readonly db: Queryable,
  ) {}

  async listThreads(
    identity: SpaceUserIdentity,
    annotationId: string,
  ): Promise<ReaderCommentThreadOut[]> {
    // Verify annotation is visible to caller before exposing its threads.
    const annResult = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`,
      [identity.spaceId, annotationId],
    );
    const ann = annResult.rows[0];
    if (!ann) throw new HttpError(404, "Annotation not found");
    await assertAnnotationReadable(this.db, identity, ann, "read");
    // Also verify the caller can still read the underlying document (e.g. space_shared
    // annotations remain accessible only while the document itself is accessible).
    const annDoc = annotationDocumentTarget(ann);
    if (annDoc) {
      await assertDocumentReadable(this.db, identity, annDoc.documentType, annDoc.documentId);
    }

    const threadResult = await this.db.query<ReaderCommentThreadRow>(
      `SELECT ${THREAD_COLUMNS} FROM reader_comment_threads
        WHERE space_id = $1 AND annotation_id = $2 AND status != 'archived'
        ORDER BY created_at ASC`,
      [identity.spaceId, annotationId],
    );
    const threads = threadResult.rows;
    if (threads.length === 0) return [];

    const threadIds = threads.map((t) => t.id);
    const placeholders = threadIds.map((_, i) => `$${i + 2}`).join(", ");
    const commentResult = await this.db.query<ReaderCommentRow>(
      `SELECT ${COMMENT_COLUMNS} FROM reader_comments
        WHERE space_id = $1 AND thread_id IN (${placeholders}) AND status = 'active'
        ORDER BY created_at ASC`,
      [identity.spaceId, ...threadIds],
    );

    const byThread = new Map<string, ReaderCommentOut[]>();
    for (const c of commentResult.rows) {
      const list = byThread.get(c.thread_id) ?? [];
      list.push(commentOut(c));
      byThread.set(c.thread_id, list);
    }

    return threads.map((t) => threadOut(t, byThread.get(t.id) ?? []));
  }

  async createComment(identity: SpaceUserIdentity, annotationId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { annotation_id: annotationId });
      return new PgCommentRepository(tx).createCommentInTransaction(identity, annotationId, body);
    });
  }

  private async createCommentInTransaction(
    identity: SpaceUserIdentity,
    annotationId: string,
    body: Record<string, unknown>,
  ): Promise<{ thread: ReaderCommentThreadOut }> {
    const annotation = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`,
      [identity.spaceId, annotationId],
    );
    const ann = annotation.rows[0];
    if (!ann) throw new HttpError(404, "Annotation not found");

    await assertAnnotationReadable(this.db, identity, ann, "write");
    const annDoc = annotationDocumentTarget(ann);
    if (annDoc) {
      await assertDocumentReadable(this.db, identity, annDoc.documentType, annDoc.documentId);
    }

    const commentBody = optionalString(body.body);
    if (!commentBody) throw new HttpError(422, "body is required");

    const now = new Date().toISOString();

    // Create or reuse the open thread, under the annotation's row lock: two
    // first comments at once must land in one thread, and nothing else keeps
    // the thread unique.
    const threadRow = await withQueryableTransaction(this.db, async (tx) => {
      await tx.query(`SELECT id FROM reader_annotations WHERE space_id = $1 AND id = $2 FOR UPDATE`, [identity.spaceId, annotationId]);
      const existingThread = await tx.query<ReaderCommentThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM reader_comment_threads
          WHERE space_id = $1 AND annotation_id = $2 AND status = 'open'
          ORDER BY created_at ASC, id ASC LIMIT 1`,
        [identity.spaceId, annotationId],
      );
      let thread = existingThread.rows[0];
      if (!thread) {
        const threadResult = await tx.query<ReaderCommentThreadRow>(
          `INSERT INTO reader_comment_threads (id, space_id, annotation_id, status, created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, 'open', $4, $5, $5) RETURNING ${THREAD_COLUMNS}`,
          [randomUUID(), identity.spaceId, annotationId, identity.userId, now],
        );
        thread = threadResult.rows[0]!;
      }
      await tx.query(
        `INSERT INTO reader_comments (id, space_id, thread_id, body, status, created_by_user_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'active', $5, $6, $6)`,
        [randomUUID(), identity.spaceId, thread.id, commentBody, identity.userId, now],
      );
      await tx.query(
        `UPDATE reader_comment_threads SET updated_at = $3 WHERE space_id = $1 AND id = $2`,
        [identity.spaceId, thread.id, now],
      );
      return thread;
    });

    const allComments = await this.db.query<ReaderCommentRow>(
      `SELECT ${COMMENT_COLUMNS} FROM reader_comments WHERE space_id = $1 AND thread_id = $2 AND status = 'active' ORDER BY created_at ASC`,
      [identity.spaceId, threadRow.id],
    );

    return { thread: threadOut(threadRow, allComments.rows.map(commentOut)) };
  }

  async updateComment(identity: SpaceUserIdentity, commentId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { comment_id: commentId });
      return new PgCommentRepository(tx).updateCommentInTransaction(identity, commentId, body);
    });
  }

  private async updateCommentInTransaction(
    identity: SpaceUserIdentity,
    commentId: string,
    body: Record<string, unknown>,
  ): Promise<ReaderCommentOut> {
    const result = await this.db.query<ReaderCommentRow>(
      `SELECT ${COMMENT_COLUMNS} FROM reader_comments WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, commentId],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Comment not found");
    if (row.created_by_user_id !== identity.userId) throw new HttpError(404, "Not found");

    const newBody = optionalString(body.body);
    const status = optionalString(body.status);

    const sets: string[] = [];
    const params: unknown[] = [identity.spaceId, commentId];
    if (newBody !== null && newBody !== undefined) {
      params.push(newBody); sets.push(`body = $${params.length}`);
    }
    if (status !== null && status !== undefined) {
      if (status !== "active" && status !== "archived") throw new HttpError(422, "Invalid status");
      params.push(status); sets.push(`status = $${params.length}`);
    }
    if (sets.length === 0) throw new HttpError(422, "No fields to update");
    params.push(new Date().toISOString()); sets.push(`updated_at = $${params.length}`);

    const updated = await this.db.query<ReaderCommentRow>(
      `UPDATE reader_comments SET ${sets.join(", ")} WHERE space_id = $1 AND id = $2 RETURNING ${COMMENT_COLUMNS}`,
      params,
    );
    return commentOut(updated.rows[0]!);
  }

  async updateThread(identity: SpaceUserIdentity, threadId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { thread_id: threadId });
      return new PgCommentRepository(tx).updateThreadInTransaction(identity, threadId, body);
    });
  }

  private async updateThreadInTransaction(
    identity: SpaceUserIdentity,
    threadId: string,
    body: Record<string, unknown>,
  ): Promise<ReaderCommentThreadOut> {
    const result = await this.db.query<ReaderCommentThreadRow>(
      `SELECT ${THREAD_COLUMNS} FROM reader_comment_threads WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, threadId],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Thread not found");

    // Load full annotation to enforce visibility + document read gate.
    const annResult = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`,
      [identity.spaceId, row.annotation_id],
    );
    const ann = annResult.rows[0];
    if (!ann) throw new HttpError(404, "Not found");
    await assertAnnotationReadable(this.db, identity, ann, "write");
    const annDoc = annotationDocumentTarget(ann);
    if (annDoc) {
      await assertDocumentReadable(this.db, identity, annDoc.documentType, annDoc.documentId);
    }
    // Only thread creator or annotation creator may change thread status.
    if (row.created_by_user_id !== identity.userId && ann.created_by_user_id !== identity.userId) {
      throw new HttpError(404, "Not found");
    }

    const status = optionalString(body.status);
    if (!status || !THREAD_STATUSES.has(status)) throw new HttpError(422, "status must be open, resolved, or archived");

    const now = new Date().toISOString();
    const updated = await this.db.query<ReaderCommentThreadRow>(
      `UPDATE reader_comment_threads SET status = $3, updated_at = $4 WHERE space_id = $1 AND id = $2 RETURNING ${THREAD_COLUMNS}`,
      [identity.spaceId, threadId, status, now],
    );

    const comments = await this.db.query<ReaderCommentRow>(
      `SELECT ${COMMENT_COLUMNS} FROM reader_comments WHERE space_id = $1 AND thread_id = $2 AND status = 'active' ORDER BY created_at ASC`,
      [identity.spaceId, threadId],
    );

    return threadOut(updated.rows[0]!, comments.rows.map(commentOut));
  }
}

// ── Reader action result types ─────────────────────────────────────────────────

interface ReaderEvidenceResult {
  id: string;
  title: string;
  status: string;
  evidence_type: string;
  source_item_id: string | null;
  source_object_type: string;
  source_object_id: string;
}

interface ReaderProposalResult {
  id: string;
  proposal_type: string;
  status: string;
  title: string;
}

// ── Reader action helpers ──────────────────────────────────────────────────────

async function loadAnnotationConnectionPolicy(
  db: Queryable,
  spaceId: string,
  ann: ReaderAnnotationRow,
): Promise<Record<string, unknown> | null> {
  if (ann.document_type === "source_item") {
    const r = await db.query<{ policy_json: unknown }>(
      `SELECT sc.policy_json
         FROM source_items ii
         JOIN source_connections sc ON sc.id = ii.connection_id
        WHERE ii.space_id = $1 AND ii.id = $2 AND ii.deleted_at IS NULL`,
      [spaceId, ann.document_id],
    );
    return (r.rows[0]?.policy_json as Record<string, unknown>) ?? null;
  }
  if (ann.document_type === "source_snapshot") {
    const r = await db.query<{ policy_json: unknown }>(
      `SELECT sc.policy_json
         FROM source_snapshots ss
         JOIN source_connections sc ON sc.id = ss.connection_id
        WHERE ss.space_id = $1 AND ss.id = $2`,
      [spaceId, ann.document_id],
    );
    return (r.rows[0]?.policy_json as Record<string, unknown>) ?? null;
  }
  return null;
}

// ── Reader actions and project summaries ───────────────────────────────────────

export class PgReaderActionRepository {
  constructor(private readonly db: Queryable) {}

  async createEvidence(identity: SpaceUserIdentity, annotationId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { annotation_id: annotationId });
      return new PgReaderActionRepository(tx).createEvidenceInTransaction(identity, annotationId, body);
    });
  }

  private async createEvidenceInTransaction(
    identity: SpaceUserIdentity,
    annotationId: string,
    body: Record<string, unknown>,
  ): Promise<ReaderEvidenceResult> {
    const annResult = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`,
      [identity.spaceId, annotationId],
    );
    const ann = annResult.rows[0];
    if (!ann) throw new HttpError(404, "Not found");
    await assertAnnotationReadable(this.db, identity, ann, "write");
    const doc = annotationDocumentTarget(ann);
    if (doc) await assertDocumentReadable(this.db, identity, doc.documentType, doc.documentId);

    const policyJson = await loadAnnotationConnectionPolicy(this.db, identity.spaceId, ann);
    if (policyJson) enforceSourceDerivedImportTarget(policyJson, "source_artifact");

    const title = optionalString(body.title) || ann.quote_text.slice(0, 80);
    const now = new Date().toISOString();
    const contentHash = sha256Hex(ann.quote_text);
    const originSourceItemId = doc?.documentType === "source_item"
      ? doc.documentId
      : doc?.documentType === "source_snapshot"
        ? (await this.db.query<{ source_item_id: string | null }>(
            `SELECT source_item_id FROM source_snapshots WHERE space_id=$1 AND id=$2`,
            [identity.spaceId, doc.documentId],
          )).rows[0]?.source_item_id ?? null
        : null;

    interface EvidenceRow {
      id: string; title: string; status: string; evidence_type: string;
      source_item_id: string | null; source_object_type: string; source_object_id: string;
    }
    const metadata = {
      annotation_id: ann.id,
      annotation_type: ann.annotation_type,
      document_type: doc?.documentType ?? null,
      document_id: doc?.documentId ?? null,
    };
    const evidenceId = await upsertCanonicalEvidence(this.db, {
      spaceId: identity.spaceId,
      projectId: ann.project_id,
      ownerUserId: ann.owner_user_id,
      visibility: ann.visibility,
      accessLevel: ann.access_level,
      // Annotation-derived Evidence is an ACL-bearing human observation, not
      // canonical Source content. Keeping it outside the SourceItem/hash
      // collision domain prevents private annotation provenance from being
      // merged into a differently visible canonical Evidence row.
      sourceItemId: null,
      originSourceItemId,
      sourceSnapshotId: doc?.documentType === "source_snapshot" ? doc.documentId : null,
      sourceObjectType: "reader_annotation",
      sourceObjectId: annotationId,
      evidenceType: "excerpt",
      title,
      contentExcerpt: ann.quote_text,
      contentHash,
      trustLevel: "normal",
      extractionMethod: "manual",
      status: "candidate",
      metadata,
      createdByUserId: identity.userId,
      observedAt: now,
    });
    const r = await this.db.query<EvidenceRow>(
      `SELECT id, title, status, evidence_type, source_item_id, source_object_type, source_object_id
         FROM extracted_evidence WHERE space_id=$1 AND id=$2`,
      [identity.spaceId, evidenceId],
    );
    if (ann.visibility === "selected_users") {
      await inheritContentAccessGrants(this.db, {
        spaceId: identity.spaceId,
        sourceResourceType: "reader_annotation",
        sourceResourceId: ann.id,
        targetResourceType: "extracted_evidence",
        targetResourceId: r.rows[0]!.id,
        inheritedAt: now,
      });
    }
    return r.rows[0]!;
  }

  async createProposal(identity: SpaceUserIdentity, annotationId: string, body: Record<string, unknown>) {
    return withQueryableTransaction(this.db, async tx => {
      await lockReaderWriteTarget(tx, identity, { annotation_id: annotationId });
      return new PgReaderActionRepository(tx).createProposalInTransaction(identity, annotationId, body);
    });
  }

  private async createProposalInTransaction(
    identity: SpaceUserIdentity,
    annotationId: string,
    body: Record<string, unknown>,
  ): Promise<ReaderProposalResult> {
    const annResult = await this.db.query<ReaderAnnotationRow>(
      `SELECT ${ANNOTATION_COLUMNS} FROM reader_annotations WHERE space_id = $1 AND id = $2 AND status = 'active'`,
      [identity.spaceId, annotationId],
    );
    const ann = annResult.rows[0];
    if (!ann) throw new HttpError(404, "Not found");
    await assertAnnotationReadable(this.db, identity, ann, "write");
    const doc = annotationDocumentTarget(ann);
    if (doc) await assertDocumentReadable(this.db, identity, doc.documentType, doc.documentId);

    const proposalType = optionalString(body.proposal_type);
    if (proposalType !== "memory_create" && proposalType !== "knowledge_create") {
      throw new HttpError(422, "proposal_type must be memory_create or knowledge_create");
    }

    const policyJson = await loadAnnotationConnectionPolicy(this.db, identity.spaceId, ann);
    if (policyJson) {
      const target = proposalType === "memory_create" ? "memory_proposal" : "knowledge";
      enforceSourceDerivedImportTarget(policyJson, target as "memory_proposal" | "knowledge");
    }

    const title = optionalString(body.title) || ann.quote_text.slice(0, 80);
    const rationale = optionalString(body.rationale) ?? "Created from reader annotation.";
    const sourceRefs = [
      { source_type: "reader_annotation", source_id: ann.id, source_trust: "untrusted_external" },
      ...(doc ? [{ source_type: doc.documentType, source_id: doc.documentId, source_trust: "untrusted_external" }] : []),
    ];

    const payload = proposalType === "knowledge_create"
      ? {
          operation: "create",
          knowledge_kind: "summary",
          title,
          content: ann.quote_text,
          content_format: "plain",
          visibility: "private",
          source_refs: sourceRefs,
        }
      : {
          operation: "create",
          proposed_content: ann.quote_text,
          memory_type: "experience",
          target_scope: "user",
          target_namespace: "source.annotation",
          provenance_entries: sourceRefs,
        };

    const row = await insertProposalRow(this.db, {
      spaceId: identity.spaceId,
      proposalType,
      title,
      payload,
      rationale,
      createdByUserId: identity.userId,
      visibility: ann.visibility,
      accessLevel: ann.access_level === "summary" ? "summary" : "full",
      riskLevel: "low",
    });
    if (ann.visibility === "selected_users") {
      await inheritContentAccessGrants(this.db, {
        spaceId: identity.spaceId,
        sourceResourceType: "reader_annotation",
        sourceResourceId: ann.id,
        targetResourceType: "proposal",
        targetResourceId: row.id,
        inheritedAt: new Date().toISOString(),
      });
    }

    return { id: row.id, proposal_type: row.proposal_type, status: row.status, title: row.title };
  }

  async listProjectAnnotations(
    identity: SpaceUserIdentity,
    projectId: string,
    limit: number,
  ): Promise<ReaderAnnotationOut[]> {
    if (!(await canAccessProject(this.db, identity.spaceId, projectId, identity.userId))) {
      throw new HttpError(404, "Project not found");
    }
    // Prefix all annotation columns with ra. to avoid ambiguity with joined tables.
    const cols = `ra.id, ra.space_id, ra.project_id, ra.document_type, ra.document_id,
  ra.annotation_type, ra.quote_text, ra.anchor_json, ra.color, ra.label, ra.visibility, ra.access_level,
  ra.status, ra.anchor_state, ra.created_by_user_id, ra.owner_user_id, ra.created_at, ra.updated_at`;
    // The Project link is an existence test, not a join: one item may be
    // linked through several active bindings, and a join would return the
    // annotation once per binding. The consent branches are those of
    // enforceConnectionReadConsent, the single-document gate, including a
    // subscriber of one of the connection's channels.
    const r = await this.db.query<WithAccessLevel<ReaderAnnotationRow>>(
      `SELECT ${cols}, ${annotationAccessLevelSql("ra", "$3")} AS effective_access_level
         FROM reader_annotations ra
         JOIN source_items ii ON ii.id = ra.document_id AND ra.document_type = 'source_item'
              AND ii.space_id = $1 AND ii.deleted_at IS NULL
         JOIN source_connections sc ON sc.id = ii.connection_id
        WHERE ra.space_id = $1
          AND ra.status = 'active'
          AND EXISTS (
            SELECT 1
              FROM project_source_item_links psil
              JOIN project_source_bindings psb
                ON psb.space_id = psil.space_id
               AND psb.id = psil.project_source_binding_id
               AND psb.status = 'active'
             WHERE psil.space_id = ii.space_id
               AND psil.source_item_id = ii.id
               AND psil.project_id = $2
               AND psil.status = 'active'
          )
          AND ${contentReadSql("reader_annotation", "ra", "$3")}
          AND ${contentReadSql("source_item", "ii", "$3")}
          AND ${sourceConnectionReaderConsentClause("sc", "$3", "ii.first_seen_at")}
        ORDER BY ra.created_at DESC
        LIMIT $4`,
      [identity.spaceId, projectId, identity.userId, limit],
    );
    return r.rows.map(annotationOut);
  }
}
