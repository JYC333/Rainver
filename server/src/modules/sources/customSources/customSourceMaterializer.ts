import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import type {
  CustomSourceHandlerOutput,
  SourcePolicyEnvelope,
} from "@rainver/protocol";
import { excerptHead } from "../../../text.js";
import type { ServerConfig } from "../../../config.js";
import { discardOriginal, originalFileName, storeOriginal, type StoredOriginal } from "../../files/index.js";
import { hasPdfHeader } from "../../files/contentTypes.js";
import { independentPoolOrNull, withQueryableTransaction, type Pool, type Queryable } from "../../routeUtils/common.js";
import { inheritContentAccessGrants } from "../../access/contentAccessInheritance.js";
import { itemFilePlace, lockItemFiles, placeItemPdfs } from "../originalFiles.js";
import { sha256, sourceDomain } from "../sourceRepositoryMappers.js";
import { projectSourceRoutingHook } from "../../projects/projectSourceRoutingRegistry.js";
import { reindexSourceItemAndEvidenceForRetrieval } from "../retrievalIndexing.js";
import {
  validateCustomSourceHandlerOutput,
  type CustomSourceContractValidationResult,
} from "./customSourceContractValidator.js";
import { effectiveSourceExecutionLimits, type SourceExecutionSettings } from "../sourceExecutionPolicy.js";
import {agentReadingDocument,agentReadingMetadata,saveSourceReadingDocument} from "../materialProcessing/documents.js";
import { upsertCanonicalEvidence } from "../evidenceIdentity.js";

/**
 * Validates and materializes source implementation output (Level 2 recipes or
 * Level 3 Custom Source handlers) into Source-owned tables only:
 * `source_items`, `source_snapshots`, `extracted_evidence`, and `artifacts`.
 * Mirrors the validate-before-write / per-item best-effort pattern used by
 * `RunMaterializationService`
 * (server/src/modules/runs/materializationService.ts) — see
 * `.agent/architecture/DATABASE_AND_TRANSACTIONS.md#external-call-boundary`
 * for why file copies are not held inside a long-lived transaction.
 *
 * An invalid output never reaches any Source write —
 * `validateCustomSourceHandlerOutput` runs to completion before the first
 * INSERT. A valid output writes only Source objects and artifacts.
 */

interface CustomSourceHandlerRunContext {
  runId: string;
  spaceId: string;
  sourceConnectionId: string;
  handlerVersionId: string;
  /** Server-owned operational provenance, independent of content retention. */
  goal?: {projectId?:string|null;id:string;bindingId:string;bindingRevision:number;implementationSha256:string|null;resultProvenance?:'agent_provided_unverified'};
}

interface CustomSourceMaterializationResult {
  status: "succeeded" | "failed" | "validation_failed";
  itemsCreated: number;
  itemsUpdated: number;
  snapshotsCreated: number;
  evidenceCreated: number;
  errors: string[];
  /** Actual source_items rows written or matched, in output order. */
  itemIds: string[];
}

type SourceMaterializationKind = "custom_source_handler" | "source_recipe" | "source_goal";

interface SourceMaterializationDescriptor {
  captureMethod: SourceMaterializationKind | "connection_scan";
  implementationVersionMetadataKey: "handler_version_id" | "recipe_version_id" | "goal_version_id";
  runMetadataKey: "handler_run_id" | "extraction_job_id" | "goal_run_id";
  artifactPathSegment: string;
  snapshotArtifactType: string;
  outputArtifactType: string;
  snapshotTitlePrefix: string;
  outputTitlePrefix: string;
  outputRunLabel: string;
}

type HandlerSnapshot = CustomSourceHandlerOutput["items"][number]["snapshots"][number];

/** Collected PDFs stored before the transaction that places them, by their path in the run's files. */
export type StoredSnapshotPdfs = Map<string, StoredOriginal>;

/** A collected PDF that waits for its item's file. */
interface PendingPdf { itemId: string; snapshot: HandlerSnapshot; original: StoredOriginal }

export class CustomSourceMaterializationService {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig,
    private readonly settings: SourceExecutionSettings,
  ) {}

  async materialize(input: {
    run: CustomSourceHandlerRunContext;
    /** Shared envelope fields (`SourcePolicyEnvelopeSchema`) — a Level 3 `CustomSourcePolicyEnvelope` is a structural superset, so both recipe and handler callers pass their envelope directly. */
    policyEnvelope: SourcePolicyEnvelope;
    /** Absolute path to the run-local `files/` directory that contains referenced snapshot files. */
    sandboxFilesRoot: string;
    /** Raw, not-yet-validated content of the sandbox `output.json`. */
    rawOutputJson: unknown;
    /** False for Level 2 recipe scans, which have no `source_handler_runs` row to update (`run.runId` is the extraction job id there). Defaults to true. */
    recordHandlerRun?: boolean;
    /** Which source implementation produced the validated output. Omitted means the Level 3 Custom Source handler path. */
    sourceKind?: SourceMaterializationKind;
    /** Server-derived metadata-only link origins; no network/file authority. */
    metadataOnlyOrigins?: string[];
    /** Required when this service works in a caller's transaction: `storeSnapshotPdfs` of the same output, called before it. */
    storedPdfs?: StoredSnapshotPdfs;
  }): Promise<CustomSourceMaterializationResult> {
    const recordHandlerRun = input.recordHandlerRun ?? true;
    const descriptor = sourceMaterializationDescriptor(input.sourceKind ?? "custom_source_handler");
    const validation = await validateCustomSourceHandlerOutput({
      raw: input.rawOutputJson,
      limits: effectiveSourceExecutionLimits(this.settings, input.policyEnvelope.limits),
      allowedNetworkOrigins: input.policyEnvelope.allowed_network_origins,
      metadataOnlyOrigins: input.metadataOnlyOrigins,
      sandboxFilesRoot: input.sandboxFilesRoot,
    });

    if (!validation.ok) {
      if (recordHandlerRun) {
        await this.recordRunResult(input.run, {
          status: "validation_failed",
          validationResult: { errors: validation.errors },
          outputArtifactId: null,
        });
      }
      return {
        status: "validation_failed",
        itemsCreated: 0,
        itemsUpdated: 0,
        snapshotsCreated: 0,
        evidenceCreated: 0,
        errors: validation.errors,
        itemIds: [],
      };
    }

    const retentionPolicy = normalizeRetentionPolicy(input.policyEnvelope.retention_policy);
    const retainedOutput = applyCustomSourceRetentionPolicy(validation.output, retentionPolicy);
    const retainedValidation = { ...validation, output: retainedOutput };
    const result = await this.materializeValidatedOutput(
      input.run,
      retainedValidation,
      input.sandboxFilesRoot,
      retentionPolicy,
      descriptor,
      input.storedPdfs ?? new Map(),
    );
    const outputArtifactId = await this.storeRawOutputArtifact(input.run, retainedOutput, descriptor);
    const status = result.errors.length > 0 ? "failed" : "succeeded";
    if (recordHandlerRun) {
      await this.recordRunResult(input.run, {
        status,
        validationResult: { warnings: validation.output.diagnostics.warnings, errors: result.errors, items_created: result.itemsCreated, items_updated: result.itemsUpdated },
        outputArtifactId,
      });
      await this.db.query(
        `UPDATE source_connections SET last_handler_run_id = $1 WHERE id = $2 AND space_id = $3`,
        [input.run.runId, input.run.sourceConnectionId, input.run.spaceId],
      );
    }

    return { status, ...result };
  }

  private async materializeValidatedOutput(
    run: CustomSourceHandlerRunContext,
    validation: Extract<CustomSourceContractValidationResult, { ok: true }>,
    sandboxFilesRoot: string,
    retentionPolicy: string,
    descriptor: SourceMaterializationDescriptor,
    storedPdfs: StoredSnapshotPdfs,
  ): Promise<{
    itemsCreated: number;
    itemsUpdated: number;
    snapshotsCreated: number;
    evidenceCreated: number;
    errors: string[];
    itemIds: string[];
  }> {
    const errors: string[] = [];
    const itemIds: string[] = [];
    let itemsCreated = 0;
    let itemsUpdated = 0;
    let snapshotsCreated = 0;
    let evidenceCreated = 0;
    const pool = independentPoolOrNull(this.db);
    // One transaction locks all its items' files at once, so a caller's transaction places its PDFs at the end.
    const pending: PendingPdf[] = [];

    for (const [index, item] of validation.output.items.entries()) {
      try {
        const { itemId, created } = await this.upsertItem(run, item, retentionPolicy, descriptor);
        itemIds.push(itemId);
        if(item.reading_content){
          await saveSourceReadingDocument(this.db,{spaceId:run.spaceId,itemId,document:agentReadingDocument(item.reading_content,item.source_uri),agentProvided:true,analysisProjectId:run.goal?.projectId,summary:item.excerpt,metadata:{...agentReadingMetadata(item.reading_content),...(run.goal?.resultProvenance?{reading_method_provenance:item.metadata?.reading_method_provenance??null,agent_run_id:item.metadata?.agent_run_id??null}:{})}});
        }
        if (created) itemsCreated++;
        else itemsUpdated++;
        await projectSourceRoutingHook().routeMaterializedItem(this.db, {
          spaceId: run.spaceId,
          sourceItemId: itemId,
        });

        for (const snapshot of item.snapshots) {
          if (!await isRawPdf(snapshot, sandboxFilesRoot)) await this.materializeSnapshot(run, itemId, snapshot, sandboxFilesRoot, descriptor);
          else if (pool) await this.savePdf(pool, run, itemId, snapshot, sandboxFilesRoot, descriptor);
          else {
            const original = storedPdfs.get(snapshot.file_path);
            if (!original) throw new Error("A collected PDF was not stored before its transaction");
            pending.push({ itemId, snapshot, original });
          }
          snapshotsCreated++;
        }
        for (const evidence of item.evidence) {
          await this.materializeEvidence(run, itemId, evidence, descriptor);
          evidenceCreated++;
        }
        if (item.evidence.length > 0) {
          await projectSourceRoutingHook().routeEvidence(this.db, {
            spaceId: run.spaceId,
            sourceItemId: itemId,
          });
        }
        await this.reindexItemForRetrieval(run.spaceId, itemId, "custom_source_materialization");
      } catch (error) {
        errors.push(
          `items[${index}] (${excerptHead(item.external_id, 128)}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (pending.length && !errors.length) await this.placePdfs(this.db, run, pending, descriptor);

    return { itemsCreated, itemsUpdated, snapshotsCreated, evidenceCreated, errors, itemIds };
  }

  private async upsertItem(
    run: CustomSourceHandlerRunContext,
    item: CustomSourceHandlerOutput["items"][number],
    retentionPolicy: string,
    descriptor: SourceMaterializationDescriptor,
  ): Promise<{ itemId: string; created: boolean }> {
    const now = new Date().toISOString();
    // Found by this connection's own id first; failing that, by the URL the
    // connection's scope already holds — the Project's items, or for a
    // personal connection its owner's items — the same reuse the built-in
    // extraction does, since that URL is unique there and a second insert of
    // it can only fail. Another member's personal copy is never reused.
    const existing = await this.db.query<{ id: string; content_state: string }>(
      `SELECT id, content_state FROM source_items
        WHERE space_id = $1::varchar AND connection_id = $2::varchar AND source_external_id = $3::varchar
        UNION ALL
       (SELECT si.id, si.content_state FROM source_items si
          JOIN source_connections owning ON owning.space_id = $1::varchar AND owning.id = $2::varchar
         WHERE si.space_id = $1::varchar AND si.deleted_at IS NULL
           AND si.project_id IS NOT DISTINCT FROM owning.project_id
           AND (owning.project_id IS NOT NULL OR si.owner_user_id IS NOT DISTINCT FROM owning.owner_user_id)
           AND (si.source_uri = $4::text OR si.canonical_uri = $4::text)
         LIMIT 1)
        LIMIT 1`,
      [run.spaceId, run.sourceConnectionId, item.external_id, item.source_uri],
    );
    const projectAnalysis=!!item.reading_content&&(!!run.goal?.projectId||(await this.db.query('SELECT 1 FROM source_connections WHERE space_id=$1 AND id=$2 AND project_id IS NOT NULL',[run.spaceId,run.sourceConnectionId])).rows.length>0);
    const contentState = projectAnalysis?'metadata_only':materializedItemContentState(item);
    const contentHash = projectAnalysis?null:sha256(item.excerpt ?? item.title ?? item.source_uri);
    const metadata = JSON.stringify({
      capture_method: descriptor.captureMethod,
      [descriptor.implementationVersionMetadataKey]: run.handlerVersionId,
      [descriptor.runMetadataKey]: run.runId,
      ...(item.metadata ?? {}),
      ...(run.goal?.resultProvenance?{result_provenance:run.goal.resultProvenance}:{}),
      ...(run.goal?{goal_id:run.goal.id,goal_binding_id:run.goal.bindingId,goal_binding_revision:run.goal.bindingRevision,goal_implementation_sha256:run.goal.implementationSha256,goal_version_id:run.handlerVersionId,goal_run_id:run.runId,capture_method:descriptor.captureMethod}:{}),
    });
    // Column limits: title varchar(1024), excerpt varchar(2048), author varchar(512).
    const title = excerptHead(item.title, 1024);
    const excerpt = projectAnalysis || item.excerpt == null ? null : excerptHead(item.excerpt, 2048);
    const author = item.author == null ? null : excerptHead(item.author, 512);

    if (existing.rows[0]) {
      const itemId = existing.rows[0].id;
      await this.db.query(
        `UPDATE source_items
            SET title = $3,
                source_uri = $4,
                excerpt = COALESCE($5, excerpt),
                author = COALESCE($6, author),
                occurred_at = COALESCE($7::timestamptz, occurred_at),
                content_hash = CASE WHEN $15::boolean THEN content_hash ELSE $8 END,
                last_seen_at = $9,
                content_state = CASE
                  WHEN $15::boolean THEN content_state
                  WHEN content_state IN ('metadata_only', 'excerpt_saved', 'extraction_failed') THEN $10::varchar
                  WHEN content_state = 'content_saved'
                    AND $10::text <> 'content_saved'
                    AND NOT EXISTS (
                      SELECT 1 FROM source_snapshots
                       WHERE source_snapshots.space_id = $1::varchar
                         AND source_snapshots.source_item_id = $2::varchar
                    )
                    THEN $10::varchar
                  ELSE content_state
                END,
                retention_policy = $12,
                metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $11::jsonb,
                source_external_id = CASE WHEN connection_id = $13::varchar THEN $14::varchar ELSE source_external_id END,
                updated_at = $9
          WHERE space_id = $1::varchar AND id = $2::varchar`,
        [
          run.spaceId,
          itemId,
          title,
          item.source_uri,
          excerpt,
          author,
          item.published_at,
          contentHash,
          now,
          contentState,
          metadata,
          retentionPolicy,
          run.sourceConnectionId,
          item.external_id,
          projectAnalysis,
        ],
      );
      return { itemId, created: false };
    }

    const itemId = randomUUID();
    await this.db.query(
      `INSERT INTO source_items (
         id, space_id, project_id, connection_id, item_type, title, source_uri, canonical_uri,
         source_domain, source_external_id, author, occurred_at, first_seen_at,
         last_seen_at, content_hash, excerpt, content_state,
         retention_policy, metadata_json, created_at, updated_at,
         owner_user_id, visibility, access_level
       ) VALUES (
         $1, $2::varchar, (SELECT project_id FROM source_connections WHERE space_id=$2::varchar AND id=$3::varchar), $3::varchar, 'external_url', $4, $5, $5,
         $6, $7, $8, $9::timestamptz, $10,
         $10, $11, $12, $13,
         $15, $14::jsonb, $10, $10,
         (SELECT owner_user_id FROM source_connections WHERE space_id = $2::varchar AND id = $3::varchar),
         (SELECT visibility FROM source_connections WHERE space_id = $2::varchar AND id = $3::varchar),
         (SELECT access_level FROM source_connections WHERE space_id = $2::varchar AND id = $3::varchar)
       )`,
      [
        itemId,
        run.spaceId,
        run.sourceConnectionId,
        title,
        item.source_uri,
        sourceDomain(item.source_uri),
        item.external_id,
        author,
        item.published_at,
        now,
        contentHash,
        excerpt,
        contentState,
        metadata,
        retentionPolicy,
      ],
    );
    await inheritContentAccessGrants(this.db, {
      spaceId: run.spaceId,
      sourceResourceType: "source_connection",
      sourceResourceId: run.sourceConnectionId,
      targetResourceType: "source_item",
      targetResourceId: itemId,
      inheritedAt: now,
    });
    return { itemId, created: true };
  }

  /**
   * Stores the PDFs of an output that a caller will materialize in its own transaction, which must not wait for their
   * bytes. Only items with files are looked at: links beside them are judged when they are materialized. What the
   * output's own rules refuse is left out; materializing names it. The caller gives back (`discardOriginal`) what its
   * transaction did not place.
   */
  async storeSnapshotPdfs(input: {
    run: Pick<CustomSourceHandlerRunContext, "spaceId" | "sourceConnectionId">;
    policyEnvelope: SourcePolicyEnvelope; sandboxFilesRoot: string; output: CustomSourceHandlerOutput;
  }): Promise<StoredSnapshotPdfs> {
    const stored: StoredSnapshotPdfs = new Map();
    const output = { ...input.output, items: input.output.items.filter((item) => item.snapshots.length) };
    const retained = applyCustomSourceRetentionPolicy(output, normalizeRetentionPolicy(input.policyEnvelope.retention_policy));
    if (!retained.items.some((item) => item.snapshots.length)) return stored;
    const validation = await validateCustomSourceHandlerOutput({
      raw: output, limits: effectiveSourceExecutionLimits(this.settings, input.policyEnvelope.limits),
      allowedNetworkOrigins: input.policyEnvelope.allowed_network_origins, sandboxFilesRoot: input.sandboxFilesRoot,
    });
    if (!validation.ok) return stored;
    const payer = (await this.db.query<{ owner_user_id: string | null }>(
      "SELECT owner_user_id FROM source_connections WHERE space_id = $1 AND id = $2", [input.run.spaceId, input.run.sourceConnectionId])).rows[0]?.owner_user_id ?? null;
    try {
      for (const item of retained.items) for (const snapshot of item.snapshots) {
        if (stored.has(snapshot.file_path) || !await isRawPdf(snapshot, input.sandboxFilesRoot)) continue;
        stored.set(snapshot.file_path, await this.storePdf(input.run.spaceId, payer, originalFileName(item.title, ".pdf"), snapshot, input.sandboxFilesRoot));
      }
    } catch (error) {
      await this.giveBack(stored.values());
      throw error;
    }
    return stored;
  }

  /** Gives back what was stored and not placed; what was placed is left as it is. */
  async giveBack(originals: Iterable<StoredOriginal>): Promise<void> {
    for (const original of originals) await discardOriginal(this.db, original.ingestId).catch(() => undefined);
  }

  private async storePdf(spaceId: string, payer: string | null, fileName: string, snapshot: HandlerSnapshot, sandboxFilesRoot: string): Promise<StoredOriginal> {
    const path = resolve(sandboxFilesRoot, snapshot.file_path);
    return storeOriginal(this.config, this.db, {
      spaceId, kind: "link", chargedUserId: payer, fileName,
      byteSize: (await stat(path)).size, bytes: createReadStream(path) as AsyncIterable<Uint8Array>,
    });
  }

  private async savePdf(
    pool: Pool, run: CustomSourceHandlerRunContext, itemId: string, snapshot: HandlerSnapshot, sandboxFilesRoot: string, descriptor: SourceMaterializationDescriptor,
  ): Promise<void> {
    const place = await itemFilePlace(pool, run.spaceId, itemId);
    const original = await this.storePdf(run.spaceId, place.payerUserId, place.fileName, snapshot, sandboxFilesRoot);
    try {
      await withQueryableTransaction(pool, (tx) => this.placePdfs(tx, run, [{ itemId, snapshot, original }], descriptor));
    } catch (error) {
      await this.giveBack([original]);
      throw error;
    }
  }

  /** Makes stored PDFs versions of their items, each with the capture that records it. A repeated collection of the same bytes keeps the version. */
  private async placePdfs(tx: Queryable, run: CustomSourceHandlerRunContext, pdfs: readonly PendingPdf[], descriptor: SourceMaterializationDescriptor): Promise<void> {
    const places = new Map<string, Awaited<ReturnType<typeof itemFilePlace>>>();
    for (const { itemId } of pdfs) if (!places.has(itemId)) places.set(itemId, await itemFilePlace(tx, run.spaceId, itemId));
    const files = await lockItemFiles(tx, run.spaceId, [...places.values()]);
    const placed = await placeItemPdfs(tx, run.spaceId, files, pdfs.map(({ itemId, original }) =>
      ({ place: places.get(itemId)!, original, originUri: null, keepSame: true })));
    const writer = new CustomSourceMaterializationService(tx, this.config, this.settings);
    for (const [index, { itemId, snapshot, original }] of pdfs.entries()) {
      await writer.recordSnapshot(run, itemId, snapshot, descriptor, {
        artifactId: randomUUID(), fileVersionId: placed[index]!.versionId,
        mimeType: "application/pdf", format: "pdf", contentHash: original.sha256,
      });
    }
  }

  private async materializeSnapshot(
    run: CustomSourceHandlerRunContext,
    sourceItemId: string,
    snapshot: CustomSourceHandlerOutput["items"][number]["snapshots"][number],
    sandboxFilesRoot: string,
    descriptor: SourceMaterializationDescriptor,
  ): Promise<void> {
    const sourcePath = resolve(sandboxFilesRoot, snapshot.file_path);
    const bytes = await readFile(sourcePath);
    const artifactId = randomUUID();
    const extension = safeExtension(extname(snapshot.file_path));
    const relativePath = join(run.spaceId, descriptor.artifactPathSegment, `${artifactId}${extension}`);
    const absoluteTarget = resolve(this.config.artifactStorageRoot, relativePath);
    await mkdir(dirname(absoluteTarget), { recursive: true });
    await copyFile(sourcePath, absoluteTarget);
    // A handler may call anything a PDF; only its bytes make it one (`isRawPdf`).
    const mimeType = snapshot.mime_type === "application/pdf" && !hasPdfHeader(bytes) ? "application/octet-stream" : snapshot.mime_type || "application/octet-stream";
    await this.recordSnapshot(run, sourceItemId, snapshot, descriptor, {
      artifactId, storagePath: relativePath, mimeType, format: extension.replace(".", "") || "bin",
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    });
  }

  /** The Artifact and the capture of one collected file. */
  private async recordSnapshot(
    run: CustomSourceHandlerRunContext, sourceItemId: string, snapshot: HandlerSnapshot, descriptor: SourceMaterializationDescriptor,
    file: { artifactId: string; mimeType: string; format: string; contentHash: string } & ({ storagePath: string } | { fileVersionId: string }),
  ): Promise<void> {
    const { artifactId } = file;
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO artifacts (
         id, space_id, artifact_type, title, content, storage_path, mime_type,
         exportable, export_formats_json, canonical_format, preview,
         created_at, updated_at, visibility, access_level, owner_user_id, trust_level, project_id, file_version_id
       ) VALUES (
         $1, $2::varchar, $8, $3, NULL, $4, $5,
         false, $6::jsonb, NULL, false,
         $7, $7,
         (SELECT visibility FROM source_items WHERE space_id = $2::varchar AND id = $9::varchar),
         (SELECT access_level FROM source_items WHERE space_id = $2::varchar AND id = $9::varchar),
         (SELECT owner_user_id FROM source_items WHERE space_id = $2::varchar AND id = $9::varchar),
         'low',
         (SELECT project_id FROM source_items WHERE space_id = $2::varchar AND id = $9::varchar),
         $10
       )`,
      [
        artifactId,
        run.spaceId,
        `${descriptor.snapshotTitlePrefix} (${snapshot.snapshot_type})`,
        "storagePath" in file ? file.storagePath : null,
        file.mimeType,
        JSON.stringify([file.format]),
        now,
        descriptor.snapshotArtifactType,
        sourceItemId,
        "fileVersionId" in file ? file.fileVersionId : null,
      ],
    );
    await inheritContentAccessGrants(this.db, {
      spaceId: run.spaceId,
      sourceResourceType: "source_item",
      sourceResourceId: sourceItemId,
      targetResourceType: "artifact",
      targetResourceId: artifactId,
      inheritedAt: now,
    });

    const snapshotId = randomUUID();
    await this.db.query(
      `INSERT INTO source_snapshots (
         id, space_id, project_id, source_item_id, connection_id, snapshot_type, artifact_id,
         content_hash, source_uri, capture_method, trust_level, metadata_json,
         captured_at, created_at, updated_at, owner_user_id, visibility, access_level
       ) VALUES (
         $1, $2::varchar, (SELECT project_id FROM source_items WHERE space_id=$2::varchar AND id=$3::varchar), $3::varchar, $4::varchar, $5, $6,
         $7, NULL, $10, 'untrusted', $8::jsonb,
         $9, $9, $9,
         (SELECT owner_user_id FROM source_items WHERE space_id = $2::varchar AND id = $3::varchar),
         (SELECT visibility FROM source_items WHERE space_id = $2::varchar AND id = $3::varchar),
         (SELECT access_level FROM source_items WHERE space_id = $2::varchar AND id = $3::varchar)
       )`,
      [
        snapshotId,
        run.spaceId,
        sourceItemId,
        run.sourceConnectionId,
        normalizeSnapshotType(snapshot.snapshot_type),
        artifactId,
        file.contentHash,
        JSON.stringify({
          [descriptor.implementationVersionMetadataKey]: run.handlerVersionId,
          [descriptor.runMetadataKey]: run.runId,
          declared_snapshot_type: snapshot.snapshot_type,
        }),
        now,
        descriptor.captureMethod,
      ],
    );
    await inheritContentAccessGrants(this.db, {
      spaceId: run.spaceId,
      sourceResourceType: "source_item",
      sourceResourceId: sourceItemId,
      targetResourceType: "source_snapshot",
      targetResourceId: snapshotId,
      inheritedAt: now,
    });
  }

  private async materializeEvidence(
    run: CustomSourceHandlerRunContext,
    sourceItemId: string,
    evidence: CustomSourceHandlerOutput["items"][number]["evidence"][number],
    descriptor: SourceMaterializationDescriptor,
  ): Promise<void> {
    const now = new Date().toISOString();
    const item = await this.db.query<{ project_id: string | null; owner_user_id: string | null; visibility: string; access_level: string }>(
      `SELECT project_id, owner_user_id, visibility, access_level FROM source_items WHERE space_id=$1 AND id=$2`,
      [run.spaceId, sourceItemId],
    );
    if (!item.rows[0]) throw new Error("Custom Source Evidence target disappeared");
    const metadata = {
      [descriptor.implementationVersionMetadataKey]: run.handlerVersionId,
      [descriptor.runMetadataKey]: run.runId,
    };
    const evidenceId = await upsertCanonicalEvidence(this.db, {
      spaceId: run.spaceId,
      projectId: item.rows[0].project_id,
      ownerUserId: item.rows[0].owner_user_id,
      visibility: item.rows[0].visibility,
      accessLevel: item.rows[0].access_level,
      sourceItemId,
      sourceObjectType: "source_item",
      sourceObjectId: sourceItemId,
      evidenceType: normalizeEvidenceType(evidence.evidence_type),
      title: excerptHead(evidence.title, 1024),
      contentExcerpt: evidence.content_excerpt == null ? null : excerptHead(evidence.content_excerpt, 4096),
      contentHash: evidence.content_excerpt ? sha256(evidence.content_excerpt) : null,
      trustLevel: "untrusted",
      extractionMethod: descriptor.captureMethod,
      confidence: evidence.confidence ?? 0.5,
      status: "candidate",
      metadata,
      observedAt: now,
    });
    await inheritContentAccessGrants(this.db, {
      spaceId: run.spaceId,
      sourceResourceType: "source_item",
      sourceResourceId: sourceItemId,
      targetResourceType: "extracted_evidence",
      targetResourceId: evidenceId,
      inheritedAt: now,
    });
  }

  private async storeRawOutputArtifact(
    run: CustomSourceHandlerRunContext,
    output: CustomSourceHandlerOutput,
    descriptor: SourceMaterializationDescriptor,
  ): Promise<string> {
    const artifactId = randomUUID();
    const content = JSON.stringify(output);
    const relativePath = join(run.spaceId, descriptor.artifactPathSegment, `${artifactId}.output.json`);
    const absolutePath = resolve(this.config.artifactStorageRoot, relativePath);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content, "utf8");
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO artifacts (
         id, space_id, artifact_type, title, content, storage_path, mime_type,
         exportable, export_formats_json, canonical_format, preview,
         created_at, updated_at, visibility, access_level, owner_user_id, trust_level
       ) VALUES (
         $1, $2::varchar, $7, $3, NULL, $4, 'application/json',
         true, $5::jsonb, 'json', false,
         $6, $6,
         (SELECT visibility FROM source_connections WHERE space_id = $2::varchar AND id = $8::varchar),
         (SELECT access_level FROM source_connections WHERE space_id = $2::varchar AND id = $8::varchar),
         (SELECT owner_user_id FROM source_connections WHERE space_id = $2::varchar AND id = $8::varchar),
         'low'
       )`,
      [
        artifactId,
        run.spaceId,
        `${descriptor.outputTitlePrefix} (${descriptor.outputRunLabel} ${run.runId})`,
        relativePath,
        JSON.stringify(["json"]),
        now,
        descriptor.outputArtifactType,
        run.sourceConnectionId,
      ],
    );
    await inheritContentAccessGrants(this.db, {
      spaceId: run.spaceId,
      sourceResourceType: "source_connection",
      sourceResourceId: run.sourceConnectionId,
      targetResourceType: "artifact",
      targetResourceId: artifactId,
      inheritedAt: now,
    });
    return artifactId;
  }

  private async reindexItemForRetrieval(spaceId: string, itemId: string, trigger: string): Promise<void> {
    await reindexSourceItemAndEvidenceForRetrieval(this.db, { spaceId, itemId, trigger }).catch((error) => {
      process.stderr.write(
        `[source.retrieval] item reindex failed (${itemId}): ${String((error as Error)?.message ?? error)}\n`,
      );
    });
  }

  private async recordRunResult(
    run: CustomSourceHandlerRunContext,
    input: {
      status: "succeeded" | "failed" | "validation_failed";
      validationResult: Record<string, unknown>;
      outputArtifactId: string | null;
    },
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.db.query(
      `UPDATE source_handler_runs
          SET status = $3,
              output_artifact_id = COALESCE($4, output_artifact_id),
              validation_result_json = $5::jsonb,
              completed_at = $6
        WHERE id = $1 AND space_id = $2`,
      [run.runId, run.spaceId, input.status, input.outputArtifactId, JSON.stringify(input.validationResult), now],
    );
  }
}

/** A raw capture that says it is a PDF and is one: only that becomes a stored file of its item. */
async function isRawPdf(snapshot: HandlerSnapshot, filesRoot: string): Promise<boolean> {
  if (snapshot.mime_type !== "application/pdf" || normalizeSnapshotType(snapshot.snapshot_type) !== "raw") return false;
  const file = await open(resolve(filesRoot, snapshot.file_path), "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(1024), 0, 1024, 0);
    return hasPdfHeader(buffer.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

const ALLOWED_SNAPSHOT_TYPES = new Set(["metadata", "raw", "extracted", "summary"]);
function sourceMaterializationDescriptor(kind: SourceMaterializationKind): SourceMaterializationDescriptor {
  if (kind === "source_goal") {
    return {
      captureMethod: "connection_scan",
      implementationVersionMetadataKey: "goal_version_id",
      runMetadataKey: "goal_run_id",
      artifactPathSegment: "source-goal",
      snapshotArtifactType: "source_goal_snapshot",
      outputArtifactType: "source_goal_output",
      snapshotTitlePrefix: "Source goal snapshot",
      outputTitlePrefix: "Source goal output",
      outputRunLabel: "goal_run_id",
    };
  }
  if (kind === "source_recipe") {
    return {
      captureMethod: "source_recipe",
      implementationVersionMetadataKey: "recipe_version_id",
      runMetadataKey: "extraction_job_id",
      artifactPathSegment: "source-recipe",
      snapshotArtifactType: "source_recipe_snapshot",
      outputArtifactType: "source_recipe_output",
      snapshotTitlePrefix: "Source Recipe snapshot",
      outputTitlePrefix: "Source Recipe output",
      outputRunLabel: "extraction_job_id",
    };
  }
  return {
    captureMethod: "custom_source_handler",
    implementationVersionMetadataKey: "handler_version_id",
    runMetadataKey: "handler_run_id",
    artifactPathSegment: "custom-source",
    snapshotArtifactType: "source_custom_source_snapshot",
    outputArtifactType: "source_custom_source_output",
    snapshotTitlePrefix: "Custom Source snapshot",
    outputTitlePrefix: "Custom Source handler output",
    outputRunLabel: "run",
  };
}

function normalizeSnapshotType(declared: string): string {
  if (ALLOWED_SNAPSHOT_TYPES.has(declared)) return declared;
  const lowered = declared.toLowerCase();
  if (lowered.includes("extract")) return "extracted";
  if (lowered.includes("summary")) return "summary";
  if (lowered.includes("raw")) return "raw";
  return "metadata";
}

const ALLOWED_EVIDENCE_TYPES = new Set([
  "document",
  "excerpt",
  "event",
  "log",
  "artifact",
  "claim",
  "summary",
]);
function normalizeEvidenceType(declared: string): string {
  return ALLOWED_EVIDENCE_TYPES.has(declared) ? declared : "excerpt";
}

function safeExtension(value: string): string {
  return value && /^[.][a-zA-Z0-9_-]{1,16}$/.test(value) ? value : "";
}

// source_items.retention_policy CHECK constraint values (server/migrations/0000_baseline.sql).
const ALLOWED_RETENTION_POLICIES = new Set([
  "metadata_only",
  "summary_only",
  "full_text",
  "full_snapshot",
  "archived",
]);
/** Falls back to the narrowest retention (metadata_only) for an unrecognized value, never to full_text — a hardcoded 'full_text' would silently widen retention beyond what Space/sources policy allows. */
function normalizeRetentionPolicy(declared: string): string {
  return ALLOWED_RETENTION_POLICIES.has(declared) ? declared : "metadata_only";
}

function materializedItemContentState(item: CustomSourceHandlerOutput["items"][number]): "metadata_only" | "excerpt_saved" | "content_saved" {
  if (item.snapshots.length > 0) return "content_saved";
  if (item.excerpt) return "excerpt_saved";
  return "metadata_only";
}

export function applyCustomSourceRetentionPolicy(
  output: CustomSourceHandlerOutput,
  retentionPolicy: string,
): CustomSourceHandlerOutput {
  const allowsText = retentionPolicy === "summary_only" ||
    retentionPolicy === "full_text" ||
    retentionPolicy === "full_snapshot" ||
    retentionPolicy === "archived";
  const allowsSnapshots = retentionPolicy === "full_snapshot" || retentionPolicy === "archived";

  return {
    ...output,
    items: output.items.map((item) => ({
      ...item,
      excerpt: allowsText ? item.excerpt : null,
      metadata: allowsText ? item.metadata : null,
      reading_content: ['full_text','full_snapshot','archived'].includes(retentionPolicy) ? item.reading_content : null,
      snapshots: allowsSnapshots ? item.snapshots : [],
      evidence: allowsText ? item.evidence : [],
    })),
  };
}
