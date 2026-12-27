import { ITEM_FETCH_JOB_SQL, isStoredTextJob, ORDINARY_EXTRACTION_JOB_SQL, textRequested, textRequesters } from "./extractionJobScope.js";
import { PDF_WITHOUT_TEXT, pdfVersionReadable } from "./pdfTextJobs.js";
import { excerptHead } from "../../text.js";
import {SourceDispatchBusyError,withSourceClaim} from './sourceDispatchExecution.js';
import {grantCapturedAccess,storeSourceReaderArtifact,saveSourceReadingDocument} from './materialProcessing/documents.js';
import { observePage } from './monitoring/pageObservation.js';
import { MonitoringAdmissionError } from '../projects/monitoringControl.js';
import { monitoringChannelControlClause } from '../projects/monitoringControl.js';
import { contentOwnerOnlySql } from '../access/contentAccessSql.js';
import { consumeMonitoringBudgets } from "../projects/monitoringControl.js";
import { createHash, randomUUID } from "node:crypto";
import { writeFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ServerConfig } from "../../config.js";
import { tryWithSessionBoundAdvisoryLock } from "../../db/advisoryLock.js";
import type { Queryable } from "../routeUtils/common.js";
import { HttpError, withQueryableTransaction } from "../routeUtils/common.js";
import { SourceBackfillExecutionService } from "./sourceBackfillExecutionService.js";
import { type SourceConnectionRow } from "./sourceRepositoryRows.js";
import {
  extractStructuredReaderContent,
  readerContentFromFetchedText,
  type StructuredReaderContent,
} from "./contentParsing.js";
import { extractPdfReaderContent } from "./pdfExtract.js";
import { hasPdfHeader } from "../files/contentTypes.js";
import { discardOriginal, findLink, keepVersion, receivedOriginal, storeOriginal, versionContent, versionInStorage, versionsWithSameContent, type StoredOriginal } from "../files/index.js";
import { authorizeSourceItemFile, itemFilePlace, lockItemFiles, placeItemPdfs, readPdfForText, type ItemFilePlace } from "./originalFiles.js";
import { currentPdfOriginal, extractedTextOfSameBytes, readStoredPdf, storedPdfOrRefuse, type PdfOriginalVersion, type SamePdfBytes } from "./pdfOriginals.js";
import { arxivHtmlUrl, arxivPdfUrl, parseArxivReference } from "./connectors/arxiv.js";
import { acquireArxivRequestSlot } from "./connectors/arxivThrottle.js";
import { LINK_INGEST_KEY, LinkDownloadFailure, mayPlaceLater, namesArxivVersion, parkAgain, parkForDownload, parkForPlaceRetry, type LargePdf, type LinkCapture } from "./linkDownload.js";
import { fetchSource, LargePdfError, type SourceFetchResult } from "./sourceFetch.js";
import type { OutboundGuard } from "./outboundUrlSafety.js";
import { normalizeUrl, sourceDomain } from "./sourceRepositoryMappers.js";
import { projectSourceRoutingHook } from "../projects/projectSourceRoutingRegistry.js";
import {
  emitSourcePostProcessingDeepAnalysisEvent,
  emitSourcePostProcessingEvent,
} from "./postProcessing/eventEmitter.js";
import { enqueueItemsForAnnotation } from "../sourceAnnotation/index.js";
import {
  reindexExtractedEvidenceAndParentForRetrieval,
  reindexSourceItemAndEvidenceForRetrieval,
} from "./retrievalIndexing.js";
import {
  fetchSourceConnection,
  SourceFetchFailure,
  type SourceFetchFailureDiagnostics,
} from "./sourceConnectionFetch.js";
import {
  backfillPageItemLimit,
  fetchBackfillPageWithNarrowing,
  nextBackfillWindow,
  type BackfillPageRequest,
} from "./sourceBackfillPageFetch.js";
import {
  getSourceChannelScanTask,
  recordChannelScanState,
} from "./sourceConnectionScheduler.js";
import {
  enforceSourceRetentionPolicy,
  normalizeSourceConnectionReadGovernance,
} from "./sourceConsent.js";
import { PgCustomSourceHandlerRepository } from "./customSources/customSourceHandlerRepository.js";
import { capturePolicyScanState } from "./capturePolicy.js";
import { inheritContentAccessGrants } from "../access/contentAccessInheritance.js";
import { sourceConnectorRegistry, type SourceConnectorHandler, type NormalizedSourceItem } from "./catalog/sourceConnectorRegistry.js";
import { observeScanCompletion } from "./scanCompletion.js";
import { CustomSourceCredentialService } from "./customSources/customSourceCredentialService.js";
import { upsertCanonicalEvidence } from "./evidenceIdentity.js";
import { retainCollectedItems, retainSafely } from "../informationCenter/library/intake.js";
import { queueChannelLinkAlertsSafely } from "../informationCenter/alerts/queue.js";
import { sourceCaptureEvidence, type SourceCaptureEvidence } from "./captureEvidence.js";

export interface SourceSnapshotInput {
    spaceId: string;
    sourceItemId: string | null;
    connectionId: string | null;
    snapshotType: "metadata" | "raw" | "extracted" | "summary";
    artifactId: string | null;
    contentHash: string | null;
    sourceUri: string | null;
    captureMethod: "manual" | "connection_scan" | "full_text" | "snapshot" | "internal";
    trustLevel: string;
    sourceVisibility: string;
    metadata: Record<string, unknown>;
    capturedAt: string;
}

export interface SourceScanItemInput {
    job: ExtractionJobRow;
    connection: ConnectionWithConnectorRow;
    itemType: "feed_entry" | "external_url" | "document";
    title: string;
    sourceUri: string | null;
    canonicalUri: string | null;
    sourceExternalId: string | null;
    author: string | null;
    occurredAt: string | null;
    contentHash: string;
    excerpt: string | null;
    metadata: Record<string, unknown>;
    capturedAt: string;
}

interface ExtractionJobRow {
  id: string;
  space_id: string;
  connection_id: string | null;
  source_item_id: string | null;
  source_object_type: string | null;
  source_object_id: string | null;
  job_type: string;
  status: string;
  metadata_json: Record<string, unknown> | null;
}

/** A saved PDF whose text could not be taken from it (unparsable, or a scan without text): the file itself is fine. */
class PdfTextFailure extends HttpError {
  constructor(message: string, readonly snapshotId: string) { super(422, message); this.name = "PdfTextFailure"; }
}

/** Nobody the text was asked for may read the version it would be of. It names no version: that one's readers see no failure. */
class PdfTextRefused extends HttpError {
  constructor(readonly asked: number) { super(403, "The saved PDF is not readable by whoever asked for its text"); this.name = "PdfTextRefused"; }
}

/** What one fetch of an item brought: a saved PDF, whose text is a separate step, or a page with its own text. */
interface FetchedBody { pdf: boolean; textFailure?: { code: string; message: string } }

interface SourceItemRow {
  id: string;
  space_id: string;
  project_id: string | null;
  connection_id: string | null;
  source_uri: string | null;
  canonical_uri: string | null;
  source_external_id: string | null;
  title: string | null;
  excerpt: string | null;
  author: string | null;
  occurred_at: unknown;
  content_state: string;
  visibility: string;
}

const JOB_COLUMNS = `
  id, space_id, connection_id, source_item_id, source_object_type, source_object_id,
  job_type, status, metadata_json
`;

const CONNECTION_SCAN_CHILD_JOB_LIMIT = 25;
/** How often a text job follows a PDF replaced under it before it gives up. */
const PDF_TEXT_VERSION_ATTEMPTS = 5;
export const SOURCE_EXTRACTION_LOCK_PREFIX = "source-extraction:";

interface ConnectionWithConnectorRow extends SourceConnectionRow {
  connector_key: string;
  provider_key: string;
  provider_display_name: string;
  monitoring_controlled?: boolean;
  channel_type: string | null;
  endpoint_url: string | null;
  fetch_frequency: string;
  schedule_rule_json: unknown;
  provider_query_json: unknown;
  channel_id: string | null;
}

interface ScanCursor {
  etag?: string;
  last_modified?: string;
  last_guid?: string;
  last_published_at?: string;
  cursor?: string;
  offset?: number;
  overlap_hours?: number;
}

export class SourceExtractionWorker {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig,
    /**
     * The outbound boundary every fetch in this worker goes through. Left out
     * in production, where the instance's guard resolves and pins the address;
     * a test supplies one pinned at its own fixture server, because the guard
     * refuses loopback for exactly the reason it exists.
     */
    private readonly guard?: OutboundGuard,
    private readonly monitoringOperationId?: string,
    private readonly sessionSignal?: AbortSignal,
  ) {}

  /** Spread into a fetch's options so the worker's guard, if any, reaches it. */
  private get guardOption(): { guard?: OutboundGuard } {
    return this.guard ? { guard: this.guard } : {};
  }

  private readonly assertSession = async (): Promise<void> => {
    this.sessionSignal?.throwIfAborted();
  };

  async runPendingJob(jobId: string, spaceId: string): Promise<ExtractionJobRow> {
    // Use the same session for ownership and all writes. A job left running
    // after connection loss is available to the next worker.
    const locked = await withSourceClaim(jobId, entered => tryWithSessionBoundAdvisoryLock(
      this.db,
      `${SOURCE_EXTRACTION_LOCK_PREFIX}${spaceId}:${jobId}`,
      (db, signal) => {
        entered();
        return new SourceExtractionWorker(db, this.config, this.guard, this.monitoringOperationId, signal)
          .runAdmittedJob(jobId, spaceId);
      },
    ));
    if (!locked.acquired) throw new SourceDispatchBusyError(`ExtractionJob ${jobId} is already running`, jobId);
    // Children obtain their own lock/session from the original connection pool.
    if (locked.value.runChildren) await this.runPendingConnectionScanChildren(locked.value.job);
    return locked.value.job;
  }

  private async runAdmittedJob(jobId: string, spaceId: string): Promise<{ job: ExtractionJobRow; runChildren: boolean }> {
    const now = new Date().toISOString();
    const claimed = await this.db.query<ExtractionJobRow>(
      `UPDATE extraction_jobs
          SET status = 'running',
              started_at = $3
        WHERE id = $1
          AND space_id = $2
          AND (status = 'pending' OR (
            status = 'running'
            AND $4::text IS NULL
            AND metadata_json->>'monitoring_operation_id' IS NULL
          ))
          AND ${ORDINARY_EXTRACTION_JOB_SQL}
          AND (metadata_json->>'monitoring_operation_id' IS NULL OR metadata_json->>'monitoring_operation_id'=$4::text)
        RETURNING ${JOB_COLUMNS}`,
      [jobId, spaceId, now,this.monitoringOperationId??null],
    );
    const job = claimed.rows[0];
    if (!job) {
      const current = await this.getJob(jobId, spaceId);
      if (!current) throw new HttpError(404, "Extraction job not found");
      if (current.status === "running") throw new SourceDispatchBusyError(`ExtractionJob ${jobId} is already running`,jobId);
      if (["succeeded", "failed", "skipped"].includes(current.status)) return { job: current, runChildren: false };
      throw new HttpError(409, `Unexpected or coordinator-owned ExtractionJob status ${current.status}`);
    }

    let runChildrenAfterSuccess = false;
    try {
      if (job.job_type === "connection_scan") {
        await this.assertChannelScanAdmitted(job);
        await this.recordChannelScanStarted(job);
        const connectionScanResult = await this.executeConnectionScan(job);
        // Settle the page on its segment before the job reads as succeeded:
        // the backfill reconciler settles a segment whose current job has
        // succeeded, and would otherwise close it before its next page.
        await this.queueBackfillContinuationIfNeeded(job, connectionScanResult);
      } else if (isBodyFetch(job)) {
        if (await this.executeBodyFetch(job) === "parked") return { job: await this.getJob(jobId, spaceId) ?? job, runChildren: false };
      } else if (
        ["normalize_activity", "normalize_artifact", "normalize_run_event"].includes(job.job_type)
      ) {
        const itemId = await withQueryableTransaction(this.db, (tx) => new SourceExtractionWorker(
          tx, this.config, this.guard, this.monitoringOperationId,
        ).executeInternalNormalization(job));
        await this.reindexItemForRetrieval(job.space_id, itemId, "source_internal_normalization");
      } else {
        throw new HttpError(422, `Unsupported pending job_type: ${job.job_type}`);
      }
      if (!isBodyFetch(job)) await this.finishJob(jobId, spaceId, "succeeded", null, null);
      // A newly captured original body enters its eligible owners' Information Library (never fails the job).
      // Only body extraction qualifies: a `manual_url` item has no collecting Source or follow, so it never could.
      const capturedItemId = job.source_item_id;
      if (capturedItemId && (job.job_type === "extract_text" || job.job_type === "snapshot")) {
        await retainSafely(this.db, (tx) => retainCollectedItems(tx, { spaceId, itemIds: [capturedItemId] }));
      }
      runChildrenAfterSuccess = job.job_type === "connection_scan";
      await this.recordChannelScanRun(job, null);
    } catch (error) {
      this.sessionSignal?.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      const refusal = error instanceof Error && error.name === "WorkAuthorityRefusal" ? (error as Error & { decision: { reason: string | null } }) : null;
      const code = refusal ? `work_${refusal.decision.reason ?? "refused"}` : error instanceof MonitoringAdmissionError || error instanceof LinkDownloadFailure ? error.code : error instanceof HttpError ? String(error.statusCode) : "run_error";
      // A stop of the channel by the work decision (its connection paused or deleted, its Project archived:
      // `workRefusalIsStop`) is no fault: the queued scan ends skipped with nothing collected, its run closes
      // `unverified`, and no failure, backoff or schedule change follows. A lost basis is still a failure (below).
      if (refusal && job.job_type === "connection_scan" && (await import("../access/workSubjects.js")).workRefusalIsStop(refusal)) {
        await this.finishJob(jobId, spaceId, "skipped", code, message);
        await this.recordChannelScanRun(job, null, true);
        const stopped = await this.getJob(jobId, spaceId);
        if (!stopped) throw new HttpError(404, "Extraction job not found");
        return { job: stopped, runChildren: false };
      }
      if(error instanceof MonitoringAdmissionError){
        await this.db.query(`UPDATE extraction_jobs SET metadata_json=COALESCE(metadata_json,'{}'::jsonb)||jsonb_build_object('monitoring_admission', $3::jsonb) WHERE id=$1 AND space_id=$2`,[job.id,job.space_id,JSON.stringify({code:error.code,reason:error.reason})]);
      }
      if (error instanceof SourceFetchFailure) {
        await this.recordJobFailureDiagnostics(job, error.diagnostics);
      }
      await this.finishJob(jobId, spaceId, "failed", code, message);
      // A history page failure belongs to its segment; like a successful
      // page, it never moves the channel's monitoring schedule.
      if (job.job_type === "connection_scan" && job.connection_id && !isBackfillJob(job)) {
        await this.recordFailedConnectionScan(job);
      }
      await this.recordChannelScanRun(job, code);
      if (job.source_item_id) await this.settleItemOfFailedJob(job, job.source_item_id);
    }
    if (job.source_item_id && ['extract_text','snapshot'].includes(job.job_type) && !record(job.metadata_json).deep_project) {
      await (await import('../informationDigest/index.js')).wakeThemeRoundsForItem(this.db, spaceId, job.source_item_id);
    }
    const updated = await this.getJob(jobId, spaceId);
    if (!updated) throw new HttpError(404, "Extraction job not found");
    return { job: updated, runChildren: runChildrenAfterSuccess };
  }

  /**
   * What a failed job leaves its item as. A saved PDF stays readable whatever became of its text (or of a later fetch),
   * as long as its file still is that version: an item without one, or whose file is lost or damaged, reads as failed.
   * A job that worked on a saved PDF which is no longer the item's current capture (a page or another PDF replaced it)
   * fails alone: the newer capture has already said how the item stands. The item lock every capture settles under
   * keeps one from landing between that check and the write.
   */
  private async settleItemOfFailedJob(job: ExtractionJobRow, itemId: string): Promise<void> {
    await withQueryableTransaction(this.db, async (tx) => {
      const locked = await tx.query("SELECT id FROM source_items WHERE space_id = $1 AND id = $2 FOR UPDATE", [job.space_id, itemId]);
      if (!locked.rows[0]) return;
      const saved = await currentPdfOriginal(tx, job.space_id, itemId);
      const stored = isStoredTextJob(job.metadata_json);
      const worked = (await tx.query<{ pdf: string | null }>(
        `SELECT CASE WHEN $4::boolean THEN j.metadata_json->>'original_snapshot_id' ELSE
            (SELECT s.id FROM source_snapshots s JOIN artifacts a ON a.space_id = s.space_id AND a.id = s.artifact_id
              WHERE s.space_id = j.space_id AND s.source_item_id = $3 AND s.id = j.source_snapshot_id
                AND s.snapshot_type = 'raw' AND a.mime_type = 'application/pdf') END AS pdf
           FROM extraction_jobs j WHERE j.space_id = $1 AND j.id = $2`,
        [job.space_id, job.id, itemId, stored])).rows[0]?.pdf ?? null;
      if ((stored || worked) && worked !== saved?.snapshot_id) return;
      const writer = new SourceExtractionWorker(tx, this.config, this.guard, this.monitoringOperationId, this.sessionSignal);
      // Whoever asked for text but may not read the current version learns nothing of its file: it is not opened, and
      // the item only stops waiting for a fetch that ended.
      const refused = saved !== null && (stored || textRequested((await writer.getJob(job.id, job.space_id))?.metadata_json))
        && await writer.pdfTextRefusal(job, itemId, saved.snapshot_id) !== null;
      if (refused && stored) return;
      const readable = refused || (saved?.file_version_id ? await versionInStorage(this.config, tx, job.space_id, saved.file_version_id).catch(() => false)
        : saved ? await readStoredPdf(this.config, saved).then((file) => file.state === "ok", () => false) : false);
      await tx.query(
        `UPDATE source_items SET content_state = CASE WHEN NOT $4::boolean THEN 'extraction_failed'
              WHEN extracted_artifact_id IS NULL THEN 'snapshot_saved' ELSE 'content_saved' END, updated_at = $3
         WHERE space_id = $1 AND id = $2 AND (NOT $6::boolean OR content_state IN ('content_queued', 'snapshot_queued'))
           -- Local work on a saved PDF says nothing of a fetch still under way.
           AND NOT ($5::boolean AND EXISTS (SELECT 1 FROM extraction_jobs WHERE extraction_jobs.space_id = $1 AND extraction_jobs.source_item_id = $2
             AND extraction_jobs.status IN ('pending', 'running') AND extraction_jobs.job_type <> 'connection_scan' AND ${ITEM_FETCH_JOB_SQL}))`,
        [job.space_id, itemId, new Date().toISOString(), readable, stored, refused],
      );
    });
  }

  private async getJob(jobId: string, spaceId: string): Promise<ExtractionJobRow | null> {
    const result = await this.db.query<ExtractionJobRow>(
      `SELECT ${JOB_COLUMNS} FROM extraction_jobs WHERE id = $1 AND space_id = $2`,
      [jobId, spaceId],
    );
    return result.rows[0] ?? null;
  }

  private async runPendingConnectionScanChildren(job: ExtractionJobRow): Promise<void> {
    const children = await this.db.query<{ id: string }>(
      `SELECT id
         FROM extraction_jobs
        WHERE space_id = $1
          AND status = 'pending'
          AND metadata_json->>'parent_job_id' = $2
        ORDER BY created_at ASC, id ASC
        LIMIT $3`,
      [job.space_id, job.id, CONNECTION_SCAN_CHILD_JOB_LIMIT],
    );
    for (const child of children.rows) {
      try {
        await this.runPendingJob(child.id, job.space_id);
      } catch (error) {
        if (error instanceof HttpError && error.statusCode === 409) continue;
        throw error;
      }
    }
  }

  private async queueFailedFollowUpsForConnection(
    job: ExtractionJobRow,
    connection: ConnectionWithConnectorRow,
    createdAt: string,
  ): Promise<void> {
    if (!this.isManualScan(job)) return;
    const policy = capturePolicyScanState(connection.capture_policy);
    if (!policy.followUpJobType) return;
    if (policy.retention !== "metadata_only") {
      enforceSourceRetentionPolicy(
        normalizeSourceConnectionReadGovernance(connection).policy,
        policy.retention,
      );
    }
    const failedItems = await this.db.query<{ id: string }>(
      `SELECT id
         FROM source_items
        WHERE space_id = $1
          AND connection_id = $2
          AND content_state = 'extraction_failed'
          AND deleted_at IS NULL
        ORDER BY updated_at ASC, id ASC
        LIMIT $3`,
      [job.space_id, connection.id, CONNECTION_SCAN_CHILD_JOB_LIMIT],
    );
    for (const item of failedItems.rows) {
      const hasActiveFollowUp = await this.hasActiveFollowUpJob(job.space_id, item.id, policy.followUpJobType);
      if (hasActiveFollowUp) continue;
      await this.db.query(
        `UPDATE source_items
            SET content_state = $3,
                retention_policy = CASE
                  WHEN retention_policy IN ('metadata_only', 'summary_only') THEN $4
                  ELSE retention_policy
                END,
                updated_at = $5
          WHERE space_id = $1
            AND id = $2
            AND content_state = 'extraction_failed'`,
        [job.space_id, item.id, policy.contentState, policy.retention, createdAt],
      );
      await this.createExtractionJob({
        spaceId: job.space_id,
        connectionId: connection.id,
        sourceItemId: item.id,
        sourceSnapshotId: null,
        jobType: policy.followUpJobType,
        metadata: {
          created_by: "connection_scan_retry",
          parent_job_id: job.id,
          retry_reason: "previous_extraction_failed",
        },
        createdAt,
      });
    }
  }

  private async finishJob(
    jobId: string,
    spaceId: string,
    status: string,
    errorCode: string | null,
    errorMessage: string | null,
    db: Queryable = this.db,
  ): Promise<ExtractionJobRow["metadata_json"]> {
    const now = new Date().toISOString();
    const result = await db.query<Pick<ExtractionJobRow, "metadata_json">>(
      `UPDATE extraction_jobs
          SET status = $3,
              completed_at = $4,
              error_code = $5,
              error_message = $6
        WHERE id = $1 AND space_id = $2
        RETURNING metadata_json`,
      [jobId, spaceId, status, now, errorCode, errorMessage],
    );
    return result.rows[0]?.metadata_json ?? null;
  }

  private async executeConnectionScan(job: ExtractionJobRow): Promise<{ seen: number; page_size: number; narrowable: boolean }> {
    if (!job.connection_id) throw new HttpError(422, "connection_scan requires connection_id");
    const channelId = stringValue(record(job.metadata_json).source_channel_id);
    const connection = await this.getConnection(job.space_id, job.connection_id, channelId);
    if(connection.monitoring_controlled && (!isBackfillJob(job) || !stringValue(record(job.metadata_json).monitoring_operation_id)))throw new HttpError(409,"Use the bounded Project monitoring operation");
    if (connection.channel_type === "search" && !connection.provider_query_json) {
      throw new HttpError(422, "Search channel is missing its executable Search Spec");
    }
    if (connection.channel_type !== "search" && !connection.endpoint_url) {
      throw new HttpError(422, "Source connection is missing endpoint_url");
    }
    const schedulerTask = connection.channel_id
      ? await getSourceChannelScanTask(this.db, connection.channel_id)
      : null;
    const cursor = scanCursor(schedulerTask?.metadata_json);
    const handler = sourceConnectorRegistry.get(connection.connector_key);
    const capabilities = handler.getCapabilities();
    const useValidators = !isBackfillJob(job) && capabilities.supports_conditional_requests;
    const headers: Record<string, string> = {};
    if (useValidators && cursor.etag) headers["If-None-Match"] = cursor.etag;
    if (useValidators && cursor.last_modified) headers["If-Modified-Since"] = cursor.last_modified;
    const narrowable = capabilities.supports_page_size_narrowing;
    // A feed has no server-side historical cursor. Freeze bounded normalized excerpts on the
    // original work row, and put only its pointer/offset on the existing segment.
    const observation = !!record(job.metadata_json).monitoring_operation_id && ['rss','atom'].includes(connection.connector_key);
    if (observation) {
      const segmentId = record(job.metadata_json).source_backfill_segment_id;
      const saved = await this.db.query<{items: NormalizedSourceItem[]}>(`SELECT j.metadata_json->'observation_items' AS items FROM source_backfill_segments s JOIN extraction_jobs j ON j.id=COALESCE(s.window_json->>'observation_job_id',s.extraction_job_id) AND j.space_id=s.space_id WHERE s.id=$1 AND s.space_id=$2 AND j.metadata_json ? 'observation_items'`,[segmentId,job.space_id]);
      if (saved.rows[0]?.items) {
        await consumeMonitoringBudgets(this.db,job.space_id,String(record(job.metadata_json).monitoring_operation_id),{pages:1,candidates:backfillMaxItems(job.metadata_json)});
        const result = await this.scanWithConnector(job,connection,handler,'',new Date().toISOString(),saved.rows[0].items);
        await this.updateJobStats(job,{seen:result.seen,created:result.created,updated:result.updated,metadata:{observation_replay:true}});
        return {seen:result.seen,page_size:backfillMaxItems(job.metadata_json),narrowable:false};
      }
    }
    const executableChannel = {
      endpoint_url: connection.endpoint_url,
      compiled_query: connection.provider_query_json,
    };
    const credential = await new CustomSourceCredentialService(this.db, this.config)
      .resolveCredentialHeader(job.space_id, connection.credential_id);
    const provider = {
      providerKey: connection.provider_key,
      providerDisplayName: connection.provider_display_name,
      connectorKey: connection.connector_key,
    };
    const maxDownloadBytes = await this.maxDownloadBytes(job.space_id);
    const credentialHeaders = credential ? { [credential.header_name]: credential.header_value } : undefined;
    const buildRequest = (window: Record<string, unknown>) => {
      const spec = isBackfillJob(job)
        ? handler.buildBackfillRequest(executableChannel, window, cursor as unknown as Record<string, unknown>)
        : handler.buildScanRequest(executableChannel, cursor as unknown as Record<string, unknown>);
      return {
        url: spec.url,
        headers: { ...headers, ...(spec.headers ?? {}) },
        ...(credentialHeaders ? { credentialHeaders } : {}),
      };
    };

    let pageSize = backfillMaxItems(job.metadata_json);
    let request = buildRequest(record(record(job.metadata_json).window));
    let response: SourceFetchResult;
    if (isBackfillJob(job)) {
      const page = await this.fetchBackfillPage({
        job, handler, provider, maxDownloadBytes, buildRequest,
      });
      response = page.response;
      pageSize = page.pageSize;
      request = page.request;
    } else {
      response = await fetchSourceConnection({
        handler,
        url: request.url,
        headers: request.headers,
        ...(request.credentialHeaders ? { credentialHeaders: request.credentialHeaders } : {}),
        maxDownloadBytes,
        backfill: false,
        provider,
        beforeAttempt: this.assertSession,
        ...this.guardOption,
      });
    }
    const completedAt = new Date().toISOString();
    if (response.notModified) {
      await this.queueFailedFollowUpsForConnection(job, connection, completedAt);
      if (!isBackfillJob(job)) await this.updateConnectionAfterScan(connection, cursor, completedAt);
      await this.updateJobStats(job, { seen: 0, created: 0, updated: 0, metadata: { not_modified: true } });
      if (!isBackfillJob(job)) {
        await this.notifyResearchScanCompleted(
          job,
          connection.channel_id,
          completedAt,
          cursor.last_published_at ?? null,
          cursor.last_published_at ?? null,
          0,
        );
      }
      return { seen: 0, page_size: pageSize, narrowable };
    }
    if (!response.isText || response.text === null) {
      throw new HttpError(415, `Source connection returned unsupported binary content (${response.contentType ?? "unknown"})`);
    }

    const raw = response.text;
    const nextCursor = {
      ...cursor,
      etag: useValidators ? response.headers.get("etag") ?? undefined : undefined,
      last_modified: useValidators ? response.headers.get("last-modified") ?? undefined : undefined,
    };
    let observationItems: NormalizedSourceItem[] | undefined;
    if (observation) {
      const plan = await this.db.query<{max_items:number}>(`SELECT (strategy_json->>'max_items')::int AS max_items FROM source_backfill_plans WHERE id=$1 AND space_id=$2`,[record(job.metadata_json).source_backfill_plan_id,job.space_id]);
      const observationCap = Math.min(10000,Math.max(0,Number(plan.rows[0]?.max_items ?? 0)));
      observationItems = handler.parseResponse(raw).slice(0,observationCap).map(item=>({...item,title:excerptHead(item.title,1024),excerpt:item.excerpt == null ? null : excerptHead(item.excerpt,2048),metadata:{feed_type:connection.connector_key}}));
      await withQueryableTransaction(this.db,async tx=>{
        await tx.query(`UPDATE extraction_jobs SET metadata_json=metadata_json||jsonb_build_object('observation_items',$3::jsonb) WHERE id=$1 AND space_id=$2`,[job.id,job.space_id,JSON.stringify(observationItems)]);
        await tx.query(`UPDATE source_backfill_segments SET window_json=window_json||jsonb_build_object('observation_job_id',$3::text) WHERE id=$1 AND space_id=$2`,[record(job.metadata_json).source_backfill_segment_id,job.space_id,job.id]);
      });
    }
    const result = await this.scanWithConnector(job, connection, handler, raw, completedAt, observationItems);
    if (!isBackfillJob(job)) {
      await this.updateConnectionAfterScan(connection, {
        ...nextCursor,
        ...result.cursor,
      }, completedAt);
    }
    await this.updateJobStats(job, {
      seen: result.seen,
      created: result.created,
      updated: result.updated,
      metadata: {
        connector_key: connection.connector_key,
        endpoint_url: request.url,
      },
    });
    if (!stringValue(record(job.metadata_json).monitoring_operation_id)) {
    await emitSourcePostProcessingEvent(this.db, {
      spaceId: job.space_id,
      sourceChannelId: connection.channel_id,
      newItemCount: result.created,
    });
    await enqueueItemsForAnnotation(this.db, {
      spaceId: job.space_id,
      sourceChannelId: connection.channel_id,
      sourceConnectionId: connection.id,
      newItemCount: result.created,
    });
    }
    if (!isBackfillJob(job)) {
      await this.notifyResearchScanCompleted(
        job,
        connection.channel_id,
        completedAt,
        cursor.last_published_at ?? null,
        result.cursor.last_published_at ?? cursor.last_published_at ?? null,
        result.created,
      );
    }
    return { seen: result.seen, page_size: pageSize, narrowable };
  }

  private async recordJobFailureDiagnostics(
    job: ExtractionJobRow,
    diagnostics: SourceFetchFailureDiagnostics,
  ): Promise<void> {
    await this.db.query(
      `UPDATE extraction_jobs
          SET metadata_json = COALESCE(metadata_json, '{}'::jsonb)
            || jsonb_build_object('failure_diagnostics', $3::jsonb)
        WHERE id = $1 AND space_id = $2`,
      [job.id, job.space_id, JSON.stringify(diagnostics)],
    );
  }

  /** Best-effort research timeline projection; a failure here must never fail the scan itself. */
  private async notifyResearchScanCompleted(
    job: ExtractionJobRow,
    sourceChannelId: string | null,
    scannedAt: string,
    scanWindowStart: string | null,
    scanWindowEnd: string | null,
    newItemCount: number,
  ): Promise<void> {
    await observeScanCompletion(this.config, this.db, {
      spaceId: job.space_id,
      sourceChannelId,
      scanJobId: job.id,
      scannedAt,
      scanWindowStart,
      scanWindowEnd,
      newItemCount,
    }).catch((error) => {
      process.stderr.write(
        `[research.scan-summary] scan projection failed (job ${job.id}): ${String((error as Error)?.message ?? error)}\n`,
      );
    });
  }

  /**
   * A date range is a logical window, not a single arXiv API page. Keep the
   * segment running and advance its saved page cursor until the API returns a
   * short page or the segment's max_items budget is exhausted.
   */
  /**
   * One history page, with the provider-failure narrowing policy applied. The
   * policy itself lives in `sourceBackfillPageFetch` so it can be exercised
   * without a database; this method only supplies the worker's dependencies.
   */
  private async fetchBackfillPage(input: {
    job: ExtractionJobRow;
    handler: SourceConnectorHandler;
    provider: { providerKey: string; providerDisplayName: string; connectorKey: string };
    maxDownloadBytes: number;
    buildRequest: (window: Record<string, unknown>) => BackfillPageRequest;
  }): Promise<{ response: SourceFetchResult; request: BackfillPageRequest; pageSize: number }> {
    const operationId=stringValue(record(input.job.metadata_json).monitoring_operation_id);
    let firstAttempt=true;
    return fetchBackfillPageWithNarrowing({
      window: record(record(input.job.metadata_json).window),
      requestedPageSize: backfillMaxItems(input.job.metadata_json),
      narrowingAllowed: input.handler.getCapabilities().supports_page_size_narrowing,
      buildRequest: input.buildRequest,
      fetchPage: ({ url, headers, credentialHeaders, timeoutMs }) => fetchSourceConnection({
        handler: input.handler,
        url,
        headers,
        ...(credentialHeaders ? { credentialHeaders } : {}),
        maxDownloadBytes: input.maxDownloadBytes,
        beforeAttempt: async () => {
          await this.assertSession();
          if (!operationId) return;
          await consumeMonitoringBudgets(this.db,input.job.space_id,operationId,firstAttempt?{source_requests:1,pages:1,candidates:backfillMaxItems(input.job.metadata_json)}:{source_requests:1});
          firstAttempt=false;
        },
        backfill: true,
        provider: input.provider,
        timeoutMs,
        ...this.guardOption,
      }),
    });
  }

  private async queueBackfillContinuationIfNeeded(
    job: ExtractionJobRow,
    result: { seen: number; page_size: number; narrowable: boolean },
  ): Promise<void> {
    const metadata = record(job.metadata_json);
    const segmentId = stringValue(metadata.source_backfill_segment_id);
    const planId = stringValue(metadata.source_backfill_plan_id);
    if (!segmentId || !planId) return;
    await withQueryableTransaction(this.db, async (db) => {
      const backfill = new SourceBackfillExecutionService(db);
      // Take the budget lock before the segment row, in dispatch's order.
      await backfill.lockBudgetForPlan(job.space_id, planId);
      const segment = await db.query<{ window_json: unknown; status: string }>(
        `SELECT window_json,status FROM source_backfill_segments WHERE id=$1 AND space_id=$2 FOR UPDATE`,
        [segmentId, job.space_id],
      );
      const current = segment.rows[0];
      if (!current || current.status !== "running") return;
      const next: {outcome:string;window:Record<string,unknown>} = record(current.window_json).observation_exhausted === true
        ? {outcome: 'exhausted', window: {...record(current.window_json), consumed_items: Number(record(current.window_json).consumed_items ?? 0) + result.seen, has_more:false, exhausted:true, partial:false}}
        : nextBackfillWindow(record(current.window_json), {
        seen: result.seen,
        pageSize: result.page_size,
        narrowable: result.narrowable,
      });
      // The page's items are settled on the segment first, so the allowance
      // below counts them.
      await db.query(
        `UPDATE source_backfill_segments SET window_json=$3::jsonb WHERE id=$1 AND space_id=$2 AND status='running'`,
        [segmentId, job.space_id, JSON.stringify(next.window)],
      );
      if (next.outcome === "exhausted") return;
      if (stringValue(metadata.monitoring_operation_id)) {
        await db.query(`UPDATE source_backfill_segments SET window_json=$3::jsonb WHERE id=$1 AND space_id=$2`,[segmentId,job.space_id,JSON.stringify({...next.window,cursor:next.window.next_cursor ?? next.window.cursor,...(result.narrowable ? {offset:next.window.consumed_items} : {}),has_more:true,exhausted:false,partial:true})]);
        return;
      }
      if (next.outcome !== "continue") return;
      // The next page is reserved against the budget it shares with sibling
      // segments and plans, not only against this segment's own window: a
      // sibling may have taken what this window was promised.
      const allowance = await backfill.continuationAllowanceLocked(job.space_id, planId, segmentId);
      const requested = Number(next.window.remaining_items);
      if (allowance <= 0) {
        // Nothing left to take: the segment stops partial at the next page,
        // which a continuation of the plan resumes from.
        await db.query(
          `UPDATE source_backfill_segments SET window_json=$3::jsonb WHERE id=$1 AND space_id=$2 AND status='running'`,
          [segmentId, job.space_id, JSON.stringify({ ...next.window, next_cursor: next.window.cursor, has_more: true, exhausted: false, partial: true })],
        );
        return;
      }
      const remaining = Math.min(requested, allowance);
      const nextWindow: Record<string, unknown> = {
        ...next.window,
        remaining_items: remaining,
        page_size: result.narrowable ? Math.min(Number(next.window.page_size), remaining) : next.window.page_size,
      };
      const nextJobId = randomUUID();
      const now = new Date().toISOString();
      await db.query(
        `INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at)
         VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,$5)`,
        [nextJobId, job.space_id, job.connection_id, JSON.stringify({ ...metadata, source_backfill_plan_id: planId, source_backfill_segment_id: segmentId, window: nextWindow }), now],
      );
      await db.query(
        `UPDATE source_backfill_segments SET extraction_job_id=$3, window_json=$4::jsonb, next_eligible_at=NULL WHERE id=$1 AND space_id=$2 AND status='running'`,
        [segmentId, job.space_id, nextJobId, JSON.stringify({ ...nextWindow, next_cursor: nextWindow.cursor, has_more: true, exhausted: false, partial: false })],
      );
    });
  }

  private async scanWithConnector(
    job: ExtractionJobRow,
    connection: ConnectionWithConnectorRow,
    handler: SourceConnectorHandler,
    raw: string,
    capturedAt: string,
    observationItems?: NormalizedSourceItem[],
  ): Promise<{ seen: number; created: number; updated: number; cursor: ScanCursor }> {
    if (connection.connector_key === 'web_page' && record(job.metadata_json).monitoring_operation_id) return this.scanPageChange(job,connection,raw,capturedAt);
    const window = record(record(job.metadata_json).window);
    const observation = ['rss','atom'].includes(connection.connector_key) && isBackfillJob(job);
    const offset = observation ? Number(window.consumed_items ?? 0) : 0;
    const parsed = observationItems ?? handler.parseResponse(raw);
    const items = parsed.slice(offset, offset + backfillPageItemLimit(window));
    if (observation && offset + items.length >= parsed.length) {
      await this.db.query(`UPDATE source_backfill_segments SET window_json=window_json||'{"observation_exhausted":true}'::jsonb WHERE id=$1 AND space_id=$2`,[record(job.metadata_json).source_backfill_segment_id,job.space_id]);
    }
    let created = 0;
    let updated = 0;
    let lastGuid: string | undefined;
    let lastPublishedAt: string | undefined;
    const providerQuery = record(connection.provider_query_json);
    const monitoringField = providerQuery.monitoring_field === "lastUpdatedDate" ? "lastUpdatedDate" : "submittedDate";
    for (const item of items) {
      if (!lastGuid && item.externalId) lastGuid = item.externalId;
      const occurredAt = monitoringField === "lastUpdatedDate"
        ? stringValue(item.metadata.updated_at) ?? item.occurredAt
        : item.occurredAt;
      if (!lastPublishedAt && occurredAt) lastPublishedAt = occurredAt;
      const sourceUri = item.itemType === "external_url" ? connection.endpoint_url : item.sourceUri;
      const outcome = await this.upsertScannedItem({
        job,
        connection,
        itemType: item.itemType ?? "feed_entry",
        title: item.title,
        sourceUri,
        canonicalUri: safeNormalizeUrl(item.canonicalUri ?? sourceUri),
        sourceExternalId: item.sourceExternalId ?? item.externalId,
        author: item.author,
        occurredAt,
        contentHash: sha256([
          item.externalId ?? "",
          sourceUri ?? "",
          item.title,
          item.excerpt ?? "",
          occurredAt ?? "",
        ].join("\n")),
        excerpt: item.excerpt,
        metadata: item.metadata,
        capturedAt,
      });
      if (outcome.created) created += 1;
      else updated += 1;
    }
    return {
      seen: items.length,
      created,
      updated,
      cursor: {
        last_guid: lastGuid,
        last_published_at: lastPublishedAt,
        ...handler.parseCursor?.(raw),
      },
    };
  }

  private async scanPageChange(job: ExtractionJobRow, connection: ConnectionWithConnectorRow, raw: string, capturedAt: string) {
    return observePage(this.db,{job,connection,raw,capturedAt},tx=>{
      const worker = new SourceExtractionWorker(tx,this.config,this.guard,this.monitoringOperationId);
      return {
        upsertScannedItemLocked: (input)=>worker.upsertScannedItemLocked(input),
        writeReaderDocumentArtifact: (...args)=>storeSourceReaderArtifact(tx,...args),
        createSourceSnapshot: (input)=>worker.createSourceSnapshot(input),
      };
    });
  }

  private async upsertScannedItem(input: Parameters<SourceExtractionWorker['upsertScannedItemLocked']>[0]): Promise<{itemId:string;created:boolean}> {
    return withQueryableTransaction(this.db,async tx=>{
      const identities=[input.canonicalUri, input.sourceUri, stringValue(input.metadata.arxiv_id), normalizeDoi(stringValue(input.metadata.doi)), `external:${input.connection.id}:${input.sourceExternalId ?? input.contentHash}`].filter((v):v is string=>!!v).sort();
      for(const key of identities)await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,[`source-item:${input.job.space_id}:${input.connection.project_id??input.connection.owner_user_id}:${key}`]);
      return new SourceExtractionWorker(tx,this.config,this.guard,this.monitoringOperationId).upsertScannedItemLocked(input);
    });
  }

  private async upsertScannedItemLocked(input: SourceScanItemInput, conflictRetry = false): Promise<{ itemId: string; created: boolean }> {
    const now = input.capturedAt;
    const author = input.author == null ? null : excerptHead(input.author, 512);
    const excerpt = input.excerpt == null ? null : excerptHead(input.excerpt, 2048);
    const arxivId = stringValue(input.metadata.arxiv_id);
    const doi = normalizeDoi(stringValue(input.metadata.doi));
    const existing = await this.db.query<{ id: string; content_state: string | null }>(
      `SELECT id, content_state
         FROM source_items
        WHERE space_id = $1
          AND deleted_at IS NULL
          AND project_id IS NOT DISTINCT FROM $12
          -- A personal item is unique per owner: another member's private
          -- copy of the same URL is theirs, never this connection's.
          AND ($12::varchar IS NOT NULL OR owner_user_id IS NOT DISTINCT FROM $13::varchar)
          AND (
            ($2::text IS NOT NULL AND canonical_uri = $3::text)
            OR ($14::text IS NOT NULL AND source_uri=$14::text)
            OR ($15::text IS NOT NULL AND metadata_json->>'page_uri'=$15::text AND metadata_json->>'after_hash'=$16::text)
            OR ($4::text IS NOT NULL AND metadata_json->>'arxiv_id' = $4::text)
            OR ($5::text IS NOT NULL AND lower(metadata_json->>'doi') = $5::text)
            OR ($6::varchar IS NOT NULL AND connection_id = $7::varchar AND source_external_id = $8::varchar)
            OR ($9::varchar IS NOT NULL AND connection_id = $10::varchar AND content_hash = $11::varchar)
          )
        LIMIT 1`,
      [
        input.job.space_id,
        input.canonicalUri,
        input.canonicalUri,
        arxivId,
        doi,
        input.sourceExternalId,
        input.connection.id,
        input.sourceExternalId,
        input.contentHash,
        input.connection.id,
        input.contentHash,
        input.connection.project_id,
        input.connection.owner_user_id,
        input.sourceUri,
        input.metadata.page_change ? input.metadata.page_uri : null,
        input.metadata.page_change ? input.metadata.after_hash : null,
      ],
    );
    const policy = capturePolicyScanState(input.connection.capture_policy);
    if (policy.retention !== "metadata_only") {
      enforceSourceRetentionPolicy(
        normalizeSourceConnectionReadGovernance(input.connection).policy,
        policy.retention,
      );
    }
    const metadata = {
      ...input.metadata,
      ...(arxivId ? { arxiv_id: arxivId } : {}),
      ...(doi ? { doi } : {}),
      capture_method: "connection_scan",
      job_id: input.job.id,
      connector_key: input.connection.connector_key,
      connection_id: input.connection.id,
      ...(input.connection.channel_id ? { source_channel_id: input.connection.channel_id } : {}),
      ...(stringValue(record(input.job.metadata_json).source_backfill_plan_id)
        ? { source_backfill_plan_id: stringValue(record(input.job.metadata_json).source_backfill_plan_id) }
        : {}),
    };
    const existingItem = existing.rows[0];
    let itemId = existingItem?.id;
    let created = false;
    if (!itemId) {
      itemId = randomUUID();
      const inserted = await this.db.query(
        `INSERT INTO source_items (
           id, space_id, project_id, connection_id, item_type, title, source_uri, canonical_uri,
           source_domain, source_external_id, author, occurred_at, first_seen_at,
           last_seen_at, content_hash, excerpt, content_state,
           retention_policy, metadata_json, created_at, updated_at,
           owner_user_id, visibility, access_level
         ) VALUES (
           $1, $2, (SELECT project_id FROM source_connections WHERE space_id=$2::varchar AND id=$3::varchar), $3, $4, $5, $6, $7,
           $8, $9, $10, $11::timestamptz, $12,
           $12, $13, $14, $15,
           $16, $17::jsonb, $12, $12,
           $18, $19, $20
         ) ON CONFLICT DO NOTHING RETURNING id`,
        [
          itemId,
          input.job.space_id,
          input.connection.id,
          input.itemType,
          excerptHead(input.title, 1024),
          input.sourceUri,
          input.canonicalUri,
          sourceDomain(input.canonicalUri ?? input.sourceUri ?? ""),
          input.sourceExternalId,
          author,
          input.occurredAt,
          now,
          input.contentHash,
          excerpt,
          policy.contentState,
          policy.retention,
          JSON.stringify({
            ...metadata,
            ...(stringValue(record(input.job.metadata_json).source_backfill_plan_id)
              ? { source_backfill_created_plan_id: stringValue(record(input.job.metadata_json).source_backfill_plan_id) }
              : {}),
          }),
          input.connection.owner_user_id,
          input.connection.visibility,
          input.connection.access_level,
        ],
      );
      if (inserted.rowCount === 0) {
        if (conflictRetry) throw new HttpError(409,'Source identity changed concurrently; retry the capture');
        return this.upsertScannedItemLocked(input,true);
      }
      if (input.connection.visibility === "selected_users") await inheritContentAccessGrants(this.db, {
        spaceId: input.job.space_id,
        sourceResourceType: "source_connection",
        sourceResourceId: input.connection.id,
        targetResourceType: "source_item",
        targetResourceId: itemId,
        inheritedAt: now,
      });
      created = true;
    } else if (!input.metadata.page_change) {
      await this.db.query(
        `UPDATE source_items
            SET title = $3,
                source_uri = COALESCE($4, source_uri),
                canonical_uri = COALESCE($5, canonical_uri),
                source_domain = COALESCE($6, source_domain),
                source_external_id = COALESCE($7, source_external_id),
                author = COALESCE($8, author),
                occurred_at = COALESCE($9::timestamptz, occurred_at),
                last_seen_at = $10,
                content_hash = $11,
                excerpt = COALESCE($12, excerpt),
                content_state = CASE
                  WHEN content_state IN ('metadata_only', 'excerpt_saved', 'extraction_failed') THEN $13
                  ELSE content_state
                END,
                retention_policy = CASE
                  WHEN retention_policy IN ('metadata_only', 'summary_only') THEN $14
                  ELSE retention_policy
                END,
                metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $15::jsonb,
                updated_at = $10
          WHERE space_id = $1 AND id = $2`,
        [
          input.job.space_id,
          itemId,
          excerptHead(input.title, 1024),
          input.sourceUri,
          input.canonicalUri,
          sourceDomain(input.canonicalUri ?? input.sourceUri ?? ""),
          input.sourceExternalId,
          author,
          input.occurredAt,
          now,
          input.contentHash,
          excerpt,
          policy.contentState,
          policy.retention,
          JSON.stringify(metadata),
        ],
      );
    }

    const sourceSnapshotId = await this.createSourceSnapshot({
      spaceId: input.job.space_id,
      sourceItemId: itemId,
      connectionId: input.connection.id,
      snapshotType: "metadata",
      artifactId: null,
      contentHash: input.contentHash,
      sourceUri: input.sourceUri,
      captureMethod: "connection_scan",
      trustLevel: input.connection.trust_level,
      sourceVisibility: input.connection.visibility,
      metadata,
      capturedAt: now,
    });
    const channelId = input.connection.channel_id ?? stringValue(record(input.job.metadata_json).source_channel_id);
    if (channelId) {
      const link = await this.db.query<{ inserted: boolean }>(
        `INSERT INTO source_channel_item_links (id, space_id, source_channel_id, source_item_id, status, matched_at, match_reason, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'active',$5,$6,$5,$5)
         ON CONFLICT (source_channel_id, source_item_id) DO UPDATE SET status='active', matched_at=EXCLUDED.matched_at, match_reason=EXCLUDED.match_reason, updated_at=EXCLUDED.updated_at
         RETURNING (xmax = 0) AS inserted`,
        [randomUUID(), input.job.space_id, channelId, itemId, now, input.sourceExternalId ? `external_id:${input.sourceExternalId}` : "canonical_uri"],
      );
      // A first link on an ordinary scan is a Channel topic's new collection: Information Center alerts are queued in
      // this transaction (never on a backfill, the Channel's first scan or a rescan; never failing the scan).
      if (link.rows[0]?.inserted && !isBackfillJob(input.job)) {
        await queueChannelLinkAlertsSafely(this.db, { spaceId: input.job.space_id, channelId, sourceItemId: itemId });
      }
      // A scan that links an item whose original was already extracted queues no new extraction, so its Channel
      // topic owners' Information Library takes it here (a no-op without a provable body; never fails the scan).
      await retainSafely(this.db, (tx) => retainCollectedItems(tx, { spaceId: input.job.space_id, itemIds: [itemId] }));
    }
    await projectSourceRoutingHook().routeMaterializedItem(this.db, {
      spaceId: input.job.space_id,
      sourceItemId: itemId,
    });
    await projectSourceRoutingHook().routeEvidence(
      this.db,
      { spaceId: input.job.space_id, sourceItemId: itemId },
      { materializeSourceItemLinks: false },
    );
    const needsFollowUp =
      Boolean(policy.followUpJobType) &&
      (
        created ||
        existingItem?.content_state === "metadata_only" ||
        existingItem?.content_state === "excerpt_saved" ||
        existingItem?.content_state === "extraction_failed"
      );
    const hasActiveFollowUp = policy.followUpJobType
      ? await this.hasActiveFollowUpJob(input.job.space_id, itemId, policy.followUpJobType)
      : false;
    if (needsFollowUp && policy.followUpJobType && !hasActiveFollowUp) {
      const backfillMetadata = isBackfillJob(input.job)
        ? {
            source_backfill_plan_id: stringValue(record(input.job.metadata_json).source_backfill_plan_id),
            source_backfill_segment_id: stringValue(record(input.job.metadata_json).source_backfill_segment_id),
          }
        : {};
      await this.createExtractionJob({
        spaceId: input.job.space_id,
        connectionId: input.connection.id,
        sourceItemId: itemId,
        sourceSnapshotId,
        jobType: policy.followUpJobType,
        metadata: { created_by: "connection_scan", parent_job_id: input.job.id, ...backfillMetadata },
        createdAt: now,
      });
    }
    await this.reindexItemForRetrieval(input.job.space_id, itemId, "source_connection_scan");
    return { itemId, created };
  }

  /**
   * An item's own body: fetch, then (once asked for) the text of a PDF, then settlement. A request that joined the job
   * is read again under its row lock before it settles, so joining before the claim, during the fetch or during the
   * text gives one result. A PDF saved here stays a success when its text cannot be taken from it, with that failure
   * recorded on the job; storage, database and session failures are never recorded away: they fail the job.
   * A job bound to a saved version (`isStoredTextJob`) only ever reads stored files, whatever its row says later.
   */
  private async executeBodyFetch(job: ExtractionJobRow): Promise<"done" | "parked"> {
    const asked = record(job.metadata_json);
    const stored = isStoredTextJob(asked);
    // What the job was parked for stands in for one fetch.
    let download = stringValue(asked[LINK_INGEST_KEY]);
    let next: "fetch" | "text" | null = stored ? "text" : download ? "fetch" : job.job_type === "snapshot" || !textRequested(asked) || asked.refetch === true ? "fetch" : "text";
    let savedHere = false, textRead = false;
    let failure: { code: string; message: string; snapshot_id?: string } | null = null;
    let refusedOf: number | null = null;
    let failed: HttpError | null = null;
    while (next) {
      if (next === "text") {
        try {
          refusedOf = null;
          if (await this.extractStoredPdfText(job, stored)) { textRead = true; failure = null; }
          // Not a PDF: the page's own text comes with its fetch. Work bound to the saved PDF never turns to its address.
          else if (stored) throw new HttpError(409, "The saved PDF was replaced while its text was being prepared");
          else { next = "fetch"; continue; }
        } catch (error) {
          if (!(error instanceof PdfTextFailure || error instanceof PdfTextRefused)) throw error;
          textRead = true;
          failure = { code: String(error.statusCode), message: error.message, ...(error instanceof PdfTextFailure ? { snapshot_id: error.snapshotId } : {}) };
          if (error instanceof PdfTextRefused) refusedOf = error.asked;
        }
      } else {
        if (stored) throw new Error("A stored PDF's text job never fetches");
        const fetched = download ? await this.placeDownload(job, download)
          : job.job_type === "snapshot" ? await this.executeSnapshot(job) : await this.executeItemFetch(job);
        if (!fetched) return "parked";
        download = undefined;
        savedHere = true;
        textRead = !fetched.pdf;
        failure = fetched.textFailure ?? null;
      }
      next = await withQueryableTransaction(this.db, async (tx) => {
        const now = record((await tx.query<Pick<ExtractionJobRow, "metadata_json">>(
          "SELECT metadata_json FROM extraction_jobs WHERE id = $1 AND space_id = $2 FOR UPDATE", [job.id, job.space_id])).rows[0]?.metadata_json);
        if (now.refetch_again === true && !stored) {
          await tx.query("UPDATE extraction_jobs SET metadata_json = (metadata_json - 'refetch_again' - $3::text) || '{\"refetch\":true}'::jsonb WHERE id = $1 AND space_id = $2", [job.id, job.space_id, LINK_INGEST_KEY]);
          return "fetch";
        }
        const wanted = textRequested(now);
        // Somebody else asked after the last answer was refused: they may be able to read it.
        if (wanted && (!textRead || refusedOf !== null && textRequesters(now).length > refusedOf)) return "text";
        const textError = wanted ? failure : null;
        if (textError) await this.releaseOptionalFollowUps(tx, job, now);
        if (textError && !savedHere) { failed = new HttpError(Number(textError.code) || 422, textError.message); return null; }
        if (textError) await tx.query("UPDATE extraction_jobs SET metadata_json = metadata_json || jsonb_build_object('text_error', $3::jsonb) WHERE id = $1 AND space_id = $2",
          [job.id, job.space_id, JSON.stringify(textError)]);
        const metadata = await this.finishJob(job.id, job.space_id, "succeeded", textError?.code ?? null, textError?.message ?? null, tx);
        if (!textError) {
          await emitSourcePostProcessingDeepAnalysisEvent(tx, { spaceId: job.space_id, sourceItemId: job.source_item_id, metadata });
        }
        return null;
      });
      if (failed) throw failed;
    }
    return "done";
  }

  /**
   * Goes on where the job was parked: the received file becomes the item's original as the first fetch settled it. Null
   * while the download is under way. One that ended without the file fails the job with its code. The file is given back
   * when the item refuses it or nothing says that a later attempt would do better; after a passing fault or a conflict the
   * job waits, longer each time, and places it later, until the ingest ends.
   */
  private async placeDownload(job: ExtractionJobRow, ingestId: string): Promise<FetchedBody | null> {
    const link = await findLink(this.db, job.space_id, ingestId);
    if (link?.state === "arriving") {
      await parkAgain(this.db, job);
      return null;
    }
    // Placed by a worker that stopped before it could settle the job.
    if (link?.state === "committed") return { pdf: true };
    if (link?.state !== "received") throw new LinkDownloadFailure(link?.failureCode ?? null);
    const capture = link.intent.capture as LinkCapture, finalUrl = stringValue(link.intent.final_url);
    try {
      const item = job.source_item_id ? await this.getItem(job.space_id, job.source_item_id) : null;
      if (!item) throw new HttpError(404, "Source item not found");
      await this.enforceItemRetentionPolicy(job.space_id, item, capture.captureMethod === "snapshot" ? "full_snapshot" : "full_text");
      const place = await itemFilePlace(this.db, job.space_id, item.id, stringValue(record(job.metadata_json).requested_by_user_id));
      const original = await receivedOriginal(this.config, this.db, job.space_id, ingestId);
      if (!original) throw new LinkDownloadFailure(null);
      await this.placePdfOriginal(job, item, place, original, { ...capture, metadata: { ...capture.metadata, ...(finalUrl ? { fetched_url: finalUrl } : {}) } });
    } catch (error) {
      if (mayPlaceLater(error)) {
        console.warn(`[sources] a downloaded PDF waits for its place: job=${job.id} ${error instanceof Error ? error.message : String(error)}`);
        await parkForPlaceRetry(this.db, job);
        return null;
      }
      await discardOriginal(this.db, ingestId).catch(() => undefined);
      throw error;
    }
    return { pdf: true };
  }

  /** A PDF above the Space's limit is downloaded on its own when a person asked for it. Nobody waits for one a Source collects. */
  private async downloadApart(
    job: ExtractionJobRow, item: SourceItemRow, pdf: LargePdf, sourceCapture: SourceCaptureEvidence | null, captureMethod: LinkCapture["captureMethod"],
  ): Promise<null> {
    const place = await itemFilePlace(this.db, job.space_id, item.id, stringValue(record(job.metadata_json).requested_by_user_id));
    await parkForDownload(this.db, this.config, job, place, pdf, {
      captureMethod, capturedAt: new Date().toISOString(), metadata: { ...pdf.contentMeta, ...(sourceCapture ? { source_capture: sourceCapture } : {}) },
    });
    return null;
  }

  /**
   * Follow-ups that only prefer the text do not wait on a text that will not come: they go on with the item's abstract.
   * They leave the job with their dispatch, so neither its failure nor a repeat dispatches them again; the ones that
   * require the text stay with the failed request.
   */
  private async releaseOptionalFollowUps(tx: Queryable, job: ExtractionJobRow, metadata: Record<string, unknown>): Promise<void> {
    const all = Array.isArray(metadata.source_post_processing_followups) ? metadata.source_post_processing_followups : [];
    const optional = all.filter((followup) => record(followup).content_source === "prefer_extracted_text");
    if (!optional.length) return;
    await tx.query("UPDATE extraction_jobs SET metadata_json = metadata_json || jsonb_build_object('source_post_processing_followups', $3::jsonb) WHERE id = $1 AND space_id = $2",
      [job.id, job.space_id, JSON.stringify(all.filter((followup) => !optional.includes(followup)))]);
    await emitSourcePostProcessingDeepAnalysisEvent(tx, { spaceId: job.space_id, sourceItemId: job.source_item_id, metadata: { source_post_processing_followups: optional } });
  }

  /** Fetches an item. HTML, Markdown and plain text become its reading text; a PDF is saved as the original alone. */
  private async executeItemFetch(job: ExtractionJobRow): Promise<FetchedBody | null> {
    if (!job.source_item_id) throw new HttpError(422, "extract_text requires source_item_id");
    const item = await this.getItem(job.space_id, job.source_item_id);
    if (!item?.source_uri) throw new HttpError(422, "Source item is missing source_uri");
    await this.enforceItemRetentionPolicy(job.space_id, item, "full_text");
    // The Source's state governing this fetch is recorded on the snapshot, so later readers prove it, not assume it.
    const sourceCapture = await sourceCaptureEvidence(this.db, job.space_id, item.connection_id);
    const resolved = await this.fetchItemSourceContent(job, item.source_uri);
    if ("largePdf" in resolved) return this.downloadApart(job, item, resolved.largePdf, sourceCapture, "full_text");
    if (resolved.response.isPdf) {
      await this.savePdfOriginal(job, item, resolved, sourceCapture, "full_text");
      return { pdf: true };
    }
    await this.saveExtractedText(job, item, resolved.readerContent ?? this.readerContentFromFetched(resolved.response, item.source_uri),
      { ...resolved.contentMeta, ...(sourceCapture ? { source_capture: sourceCapture } : {}) });
    return { pdf: false };
  }

  /** Stores a fetched PDF, before any transaction, and makes it a version of the item. */
  private async savePdfOriginal(
    job: ExtractionJobRow, item: SourceItemRow, resolved: { response: SourceFetchResult; contentMeta: Record<string, unknown> },
    sourceCapture: SourceCaptureEvidence | null, captureMethod: "full_text" | "snapshot",
  ): Promise<void> {
    const capturedAt = new Date().toISOString();
    const { bytes } = resolved.response;
    if (!bytes || !hasPdfHeader(bytes)) throw new HttpError(415, "The response declared a PDF but did not contain one");
    const place = await itemFilePlace(this.db, job.space_id, item.id, stringValue(record(job.metadata_json).requested_by_user_id));
    const original = await storeOriginal(this.config, this.db, {
      spaceId: job.space_id, kind: "link", chargedUserId: place.payerUserId, fileName: place.fileName,
      byteSize: bytes.byteLength, bytes: [bytes], originUri: item.source_uri,
    }, this.sessionSignal);
    try {
      await this.placePdfOriginal(job, item, place, original, {
        captureMethod, capturedAt, metadata: { ...resolved.contentMeta, ...(sourceCapture ? { source_capture: sourceCapture } : {}) },
      });
    } catch (error) {
      await discardOriginal(this.db, original.ingestId).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Makes a stored PDF the item's version captured when its response arrived. Identical bytes keep the version (and its
   * links) already saved, also when its file was lost: the new copy stands in for it. Under the item lock it becomes the
   * item's original only while no later capture stands. What it cannot place is the caller's to give back.
   */
  private async placePdfOriginal(
    job: ExtractionJobRow, item: SourceItemRow, place: ItemFilePlace, original: StoredOriginal,
    capture: { captureMethod: "full_text" | "snapshot"; capturedAt: string; metadata: Record<string, unknown> },
  ): Promise<void> {
    const spaceId = job.space_id, { captureMethod, capturedAt } = capture;
    // What the standing version holds is known only once a job has read it; that never happens under a lock.
    const before = await currentPdfOriginal(this.db, spaceId, item.id);
    if (before?.file_version_id) await versionContent(this.db, spaceId, before.file_version_id, this.config);
    await withQueryableTransaction(this.db, async (tx) => {
      const writer = new SourceExtractionWorker(tx, this.config, this.guard, this.monitoringOperationId, this.sessionSignal);
      const files = await lockItemFiles(tx, spaceId, [place]);
      const standing = await currentPdfOriginal(tx, spaceId, item.id);
      const content = standing?.file_version_id ? await versionContent(tx, spaceId, standing.file_version_id) : null;
      let snapshotId = standing?.snapshot_id, artifactId = standing?.artifact_id, current = true;
      if (standing && content?.sha256 === original.sha256 && content.fileId === files.get(item.id)?.id) {
        await keepVersion(tx, spaceId, content.versionId, original);
      } else {
        const [placed] = await placeItemPdfs(tx, spaceId, files, [{ place, original, originUri: item.source_uri }]);
        artifactId = await writer.insertRawArtifact(spaceId, item.id, item.visibility, item.title ?? "snapshot", {
          fileVersionId: placed!.versionId, mimeType: "application/pdf",
        });
        snapshotId = await writer.createSourceSnapshot({
          spaceId, sourceItemId: item.id, connectionId: item.connection_id, snapshotType: "raw", artifactId,
          contentHash: original.sha256, sourceUri: item.source_uri, captureMethod, trustLevel: "normal", sourceVisibility: item.visibility,
          metadata: { job_id: job.id, ...capture.metadata }, capturedAt,
        });
        current = (await currentPdfOriginal(tx, spaceId, item.id))?.snapshot_id === snapshotId;
      }
      // Text of an earlier version stays readable; it never stands for this one (`currentPdfOriginal` tells them apart).
      await tx.query(
        `UPDATE source_items
            SET raw_artifact_id = CASE WHEN $6::boolean THEN $3 ELSE raw_artifact_id END,
                content_state = CASE WHEN extracted_artifact_id IS NULL THEN 'snapshot_saved' ELSE 'content_saved' END,
                content_hash = CASE WHEN $6::boolean AND extracted_artifact_id IS NULL THEN $4 ELSE content_hash END,
                -- Fetching an archived PDF again never takes its archive retention back.
                retention_policy = CASE WHEN $7::boolean AND retention_policy IN ('full_snapshot', 'archived') THEN retention_policy ELSE $5 END,
                updated_at = now()
          WHERE space_id = $1 AND id = $2`,
        [spaceId, item.id, artifactId, original.sha256, captureMethod === "snapshot" ? "full_snapshot" : "full_text", current, standing !== null],
      );
      await tx.query(`UPDATE extraction_jobs SET source_snapshot_id = $3 WHERE id = $1 AND space_id = $2`, [job.id, spaceId, snapshotId]);
    });
  }

  /**
   * The text of the PDF an item currently is, from its saved bytes, which are checked first: text of the same bytes
   * already extracted is reused where someone who asked may read it too, otherwise it is parsed now. When a newer version
   * was saved meanwhile, this text stays that version's history and the newer one is read next. False when the item's
   * current capture is not a PDF. A lost or damaged file is refused by name; a PDF without usable text is a
   * `PdfTextFailure` of its version (the job names the version it read).
   *
   * Being asked for one version's text is no authority over another: before a version's bytes are read, its text reused
   * or anything derived from it, someone who asked must be able to read that very version now. A job bound to a version
   * (`stored`) moves to one that replaced it only then, and otherwise ends saying only that its own was replaced.
   */
  private async extractStoredPdfText(job: ExtractionJobRow, stored: boolean): Promise<boolean> {
    if (!job.source_item_id) return false;
    let bound = stored ? stringValue(record(job.metadata_json).original_snapshot_id) : null;
    if (stored && !bound) throw new HttpError(409, "This request names no saved PDF version; ask for its text again");
    for (let attempt = 0; attempt < PDF_TEXT_VERSION_ATTEMPTS; attempt += 1) {
      const item = await this.getItem(job.space_id, job.source_item_id);
      const original = item && await currentPdfOriginal(this.db, job.space_id, item.id);
      if (!item || !original) return false;
      const refused = await this.pdfTextRefusal(job, item.id, original.snapshot_id);
      if (refused) throw bound && bound !== original.snapshot_id ? new HttpError(409, "The saved PDF was replaced while its text was being prepared") : refused;
      if (bound && bound !== original.snapshot_id) {
        bound = original.snapshot_id;
        await this.db.query("UPDATE extraction_jobs SET metadata_json = metadata_json || jsonb_build_object('original_snapshot_id', $3::text) WHERE id = $1 AND space_id = $2", [job.id, job.space_id, bound]);
      }
      await this.enforceItemRetentionPolicy(job.space_id, item, "full_text");
      await this.db.query(`UPDATE extraction_jobs SET source_snapshot_id = $3 WHERE id = $1 AND space_id = $2`, [job.id, job.space_id, original.snapshot_id]);
      const { bytes, same } = await this.storedPdfForText(job, item.id, original);
      let text = await extractedTextOfSameBytes(this.db, job.space_id, item.id, same,
        async (snapshotId) => await this.pdfTextRefusal(job, item.id, original.snapshot_id, snapshotId) === null);
      // The words are the same; the address the other version was read from is not this one's.
      if (text) text = { ...text, source_uri: item.source_uri };
      else {
        try {
          text = await extractPdfReaderContent(new Uint8Array(bytes), item.source_uri);
        } catch (error) {
          this.sessionSignal?.throwIfAborted();
          throw new PdfTextFailure(error instanceof Error ? error.message : String(error), original.snapshot_id);
        }
        if (!text.plain_text.trim()) throw new PdfTextFailure(PDF_WITHOUT_TEXT, original.snapshot_id);
        // Parsing is slow; access may have been withdrawn meanwhile.
        const withdrawn = await this.pdfTextRefusal(job, item.id, original.snapshot_id);
        if (withdrawn) throw withdrawn;
      }
      // What the capture proved (address, Source state at that moment) belongs to the text taken from it.
      const { job_id: _captureJob, ...captured } = original.metadata_json ?? {};
      if (await this.saveExtractedText(job, item, text, captured, original.snapshot_id)) return true;
    }
    throw new HttpError(409, "The saved PDF kept changing while its text was being prepared");
  }

  /** The bytes of a version whose text was asked for, opened as one of the people who asked, and what tells its equals. */
  private async storedPdfForText(job: ExtractionJobRow, itemId: string, original: PdfOriginalVersion): Promise<{ bytes: Buffer; same: SamePdfBytes }> {
    if (!original.file_version_id) return { bytes: await storedPdfOrRefuse(this.config, original), same: { versionIds: [], contentHash: original.content_hash } };
    for (const userId of textRequesters((await this.getJob(job.id, job.space_id))?.metadata_json)) {
      const authorized = await authorizeSourceItemFile(this.db, { spaceId: job.space_id, userId, includeOversight: true }, itemId, original.file_version_id);
      if (!authorized) continue;
      const found = await readPdfForText(this.config, this.db, authorized);
      if (found.state === "missing") throw new HttpError(410, "The saved file is no longer in storage");
      if (found.state === "damaged") throw new HttpError(422, "The saved file is damaged or is not a PDF");
      if (found.state === "too_large") throw new PdfTextFailure("This PDF is too large to extract text", original.snapshot_id);
      return { bytes: found.bytes, same: { versionIds: await versionsWithSameContent(this.db, job.space_id, original.file_version_id), contentHash: null } };
    }
    throw new PdfTextRefused(textRequesters(job.metadata_json).length);
  }

  /** Null while someone the job's text was asked for, as recorded now, may read this version (and every other one named). */
  private async pdfTextRefusal(job: ExtractionJobRow, itemId: string, ...snapshotIds: string[]): Promise<PdfTextRefused | null> {
    const asked = textRequesters((await this.getJob(job.id, job.space_id))?.metadata_json);
    for (const userId of asked) {
      let reads = true;
      for (const snapshotId of snapshotIds) reads &&= await pdfVersionReadable(this.db, { spaceId: job.space_id, userId }, itemId, snapshotId);
      if (reads) return null;
    }
    return new PdfTextRefused(asked.length);
  }

  /** False: the text was kept as the history of `rawSnapshotId`, which a newer capture has replaced. */
  private async saveExtractedText(
    job: ExtractionJobRow, item: SourceItemRow, readerContent: StructuredReaderContent, metadata: Record<string, unknown>, rawSnapshotId?: string,
  ): Promise<boolean> {
    const text = readerContent.plain_text;
    const method = readerContent.extraction_method === "pdf_text_v1" ? "pdf_text_v1" : "full_text";
    const now = new Date().toISOString();
    const saved = await saveSourceReadingDocument(this.db, {
      spaceId: job.space_id, itemId: item.id, document: readerContent, metadata: { job_id: job.id, ...metadata }, ...(rawSnapshotId ? { rawSnapshotId } : {}),
    });
    const { artifactId, snapshotId: sourceSnapshotId, contentHash, access } = saved;
    if (saved.current === false) return false;
    if (!access) throw new Error("Evidence source item disappeared");
    const evidenceId = await upsertCanonicalEvidence(this.db, {
      spaceId: job.space_id,
      projectId: access.project_id ?? item.project_id ?? null,
      ownerUserId: access.owner_user_id,
      visibility: access.visibility,
      accessLevel: access.access_level,
      sourceItemId: item.id,
      extractionJobId: job.id,
      sourceSnapshotId,
      sourceObjectType: "source_item",
      sourceObjectId: item.id,
      evidenceType: "document",
      title: item.title ?? "Extracted text",
      contentExcerpt: excerptHead(text, 4000),
      contentHash,
      artifactId,
      sourceUri: item.source_uri,
      sourceTitle: item.title,
      trustLevel: "normal",
      extractionMethod: method,
      confidence: 0.7,
      status: "candidate",
      metadata: {},
      observedAt: now,
    });
    if (access.visibility === "selected_users") await grantCapturedAccess(this.db, job.space_id, access, { type: "extracted_evidence", id: evidenceId }, now);
    await projectSourceRoutingHook().routeEvidence(this.db, {
      spaceId: job.space_id,
      sourceItemId: item.id,
    });
    await this.reindexEvidenceForRetrieval(job.space_id, evidenceId, "source_text_extraction");

    await this.db.query(
      `UPDATE extraction_jobs SET source_snapshot_id = $3 WHERE id = $1 AND space_id = $2`,
      [job.id, job.space_id, sourceSnapshotId],
    );
    return true;
  }

  /** Archives the fetched original; a page's text comes with it, a PDF's is a separate step (`executeBodyFetch`). */
  private async executeSnapshot(job: ExtractionJobRow): Promise<FetchedBody | null> {
    if (!job.source_item_id) throw new HttpError(422, "snapshot requires source_item_id");
    const item = await this.getItem(job.space_id, job.source_item_id);
    if (!item?.source_uri) throw new HttpError(422, "Source item is missing source_uri");
    await this.enforceItemRetentionPolicy(job.space_id, item, "full_snapshot");

    const sourceCapture = await sourceCaptureEvidence(this.db, job.space_id, item.connection_id);
    const resolved = await this.fetchItemSourceContent(job, item.source_uri);
    if ("largePdf" in resolved) return this.downloadApart(job, item, resolved.largePdf, sourceCapture, "snapshot");
    const response = resolved.response;
    if (response.isPdf) {
      await this.savePdfOriginal(job, item, resolved, sourceCapture, "snapshot");
      return { pdf: true };
    }
    const rawContent = this.rawContentFromFetched(response);
    const artifactId = await this.writeRawArtifact(job.space_id, item.id, item.visibility, item.title ?? "snapshot", rawContent);
    const contentHash = sha256(rawContent.content);
    const now = new Date().toISOString();
    const rawSnapshotId = await this.createSourceSnapshot({
      spaceId: job.space_id,
      sourceItemId: item.id,
      connectionId: item.connection_id,
      snapshotType: "raw",
      artifactId,
      contentHash,
      sourceUri: item.source_uri,
      captureMethod: "snapshot",
      trustLevel: "normal",
      sourceVisibility: item.visibility,
      metadata: { job_id: job.id, ...resolved.contentMeta },
      capturedAt: now,
    });
    await this.db.query(
      `UPDATE source_items
          SET content_state = 'snapshot_saved',
              retention_policy = 'full_snapshot',
              raw_artifact_id = $3,
              content_hash = $4,
              updated_at = $5
        WHERE space_id = $1 AND id = $2`,
      [job.space_id, item.id, artifactId, contentHash, now],
    );

    let textFailure: FetchedBody["textFailure"];
    try {
      const readerContent = resolved.readerContent
        ?? this.readerContentFromFetched(response, item.source_uri);
      const text = readerContent.plain_text;
      if (text || readerContent.content_json.content.length > 0) {
        const extractedId = await storeSourceReaderArtifact(this.db,
          job.space_id,
          item.id,
          item.title ?? readerContent.title ?? "extracted",
          readerContent,
          { job_id: job.id, ...resolved.contentMeta },
        );
        await this.createSourceSnapshot({
          spaceId: job.space_id,
          sourceItemId: item.id,
          connectionId: item.connection_id,
          snapshotType: "extracted",
          artifactId: extractedId,
          contentHash: sha256(text),
          sourceUri: item.source_uri,
          captureMethod: "snapshot",
          trustLevel: "normal",
          sourceVisibility: item.visibility,
          metadata: { job_id: job.id, raw_source_snapshot_id: rawSnapshotId, ...resolved.contentMeta, ...(sourceCapture ? { source_capture: sourceCapture } : {}) },
          capturedAt: now,
        });
        await this.db.query(
          `UPDATE source_items
              SET extracted_artifact_id = $3,
                  content_state = 'content_saved',
                  retention_policy = 'full_snapshot',
                  content_hash = $4,
                  updated_at = $5
            WHERE space_id = $1 AND id = $2`,
          [job.space_id, item.id, extractedId, sha256(text), now],
        );
      }
    } catch (error) {
      // The archive succeeded even when the page's text could not be taken; a request for that text is told so.
      textFailure = { code: error instanceof HttpError ? String(error.statusCode) : "run_error", message: error instanceof Error ? error.message : String(error) };
    }

    await this.db.query(
      `UPDATE extraction_jobs SET source_snapshot_id = $3 WHERE id = $1 AND space_id = $2`,
      [job.id, job.space_id, rawSnapshotId],
    );
    return { pdf: false, ...(textFailure ? { textFailure } : {}) };
  }

  private async executeInternalNormalization(job: ExtractionJobRow): Promise<string> {
    const sourceType = job.source_object_type;
    const sourceId = job.source_object_id;
    if (!sourceType || !sourceId) {
      throw new HttpError(422, "Internal normalization requires source_object_type/id");
    }
    const payload = await this.loadInternalSource(job.space_id, sourceType, sourceId);
    const now = new Date().toISOString();
    const existing = await this.db.query<{ id: string }>(
      `SELECT id FROM source_items
        WHERE space_id = $1 AND source_object_type = $2 AND source_object_id = $3
          AND metadata_json->>'capture_method' = 'internal'
          AND metadata_json->>'job_id' = $4 AND deleted_at IS NULL
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [job.space_id, sourceType, sourceId, job.id],
    );
    const itemId = existing.rows[0]?.id ?? randomUUID();
    if (!existing.rows[0]) await this.db.query(
      `INSERT INTO source_items (
         id, space_id, project_id, item_type, source_object_type, source_object_id,
         title, excerpt, content_state, retention_policy,
         metadata_json, first_seen_at, last_seen_at, created_at, updated_at, owner_user_id, visibility, access_level
       ) VALUES (
         $1, $2, $12, $3, $3, $4,
         $5, $6, 'excerpt_saved', 'summary_only',
         $7::jsonb, $8, $8, $8, $8, $9, $10, $11
       )
       ON CONFLICT DO NOTHING`,
      [
        itemId,
        job.space_id,
        sourceType,
        sourceId,
        payload.title,
        excerptHead(payload.excerpt, 2048),
        JSON.stringify({ capture_method: "internal", job_id: job.id }),
        now,
        payload.ownerUserId,
        payload.visibility,
        payload.accessLevel,
        payload.projectId,
      ],
    );
    if (payload.visibility === "selected_users") await inheritContentAccessGrants(this.db, {
      spaceId: job.space_id,
      sourceResourceType: payload.sourceResourceType,
      sourceResourceId: payload.sourceResourceId,
      targetResourceType: "source_item",
      targetResourceId: itemId,
      inheritedAt: now,
    });
    const evidenceId = await upsertCanonicalEvidence(this.db, {
      spaceId: job.space_id,
      projectId: payload.projectId,
      ownerUserId: payload.ownerUserId,
      visibility: payload.visibility,
      accessLevel: payload.accessLevel,
      sourceItemId: itemId,
      extractionJobId: job.id,
      sourceObjectType: sourceType,
      sourceObjectId: sourceId,
      evidenceType: payload.evidenceType,
      title: payload.title,
      contentExcerpt: payload.excerpt,
      contentHash: sha256(payload.excerpt),
      trustLevel: "normal",
      extractionMethod: "internal_normalization",
      confidence: 0.8,
      status: "candidate",
      metadata: {},
      observedAt: now,
    });
    if (payload.visibility === "selected_users") await inheritContentAccessGrants(this.db, {
      spaceId: job.space_id,
      sourceResourceType: "source_item",
      sourceResourceId: itemId,
      targetResourceType: "extracted_evidence",
      targetResourceId: evidenceId,
      inheritedAt: now,
    });
    await this.db.query(
      `UPDATE extraction_jobs
          SET source_item_id = $3,
              items_seen = 1,
              items_created = 1
        WHERE id = $1 AND space_id = $2`,
      [job.id, job.space_id, itemId],
    );
    return itemId;
  }

  private async loadInternalSource(
    spaceId: string,
    sourceType: string,
    sourceId: string,
  ): Promise<{
    title: string;
    excerpt: string;
    evidenceType: string;
    ownerUserId: string | null;
    visibility: string;
    accessLevel: string;
    projectId: string | null;
    sourceResourceType: "activity" | "artifact" | "run";
    sourceResourceId: string;
  }> {
    if (sourceType === "activity_record") {
      const row = await this.db.query<{ title: string | null; content: string | null; project_id: string | null; owner_user_id: string | null; visibility: string; access_level: string }>(
        `SELECT title, content, project_id, owner_user_id, visibility, access_level FROM activity_records
          WHERE space_id = $1 AND id = $2 AND status NOT IN ('archived', 'failed')
            -- Owner-only rows never become evidence: evidence does not carry the owner-only rule.
            AND NOT ${contentOwnerOnlySql("activity", "activity_records")}`,
        [spaceId, sourceId],
      );
      const activity = row.rows[0];
      if (!activity) throw new HttpError(404, "Activity record not found");
      return {
        title: activity.title ?? "Activity",
        excerpt: excerptHead(activity.content ?? "", 4000),
        evidenceType: "event",
        ownerUserId: activity.owner_user_id,
        visibility: activity.visibility,
        accessLevel: activity.access_level,
        projectId: activity.project_id,
        sourceResourceType: "activity",
        sourceResourceId: sourceId,
      };
    }
    if (sourceType === "artifact") {
      const row = await this.db.query<{ title: string | null; content: string | null; project_id: string | null; owner_user_id: string | null; visibility: string; access_level: string }>(
        `SELECT title, content, project_id, owner_user_id, visibility, access_level FROM artifacts WHERE space_id = $1 AND id = $2`,
        [spaceId, sourceId],
      );
      const artifact = row.rows[0];
      if (!artifact) throw new HttpError(404, "Artifact not found");
      return {
        title: artifact.title ?? "Artifact",
        excerpt: excerptHead(artifact.content ?? "", 4000),
        evidenceType: "artifact",
        ownerUserId: artifact.owner_user_id,
        visibility: artifact.visibility,
        accessLevel: artifact.access_level,
        projectId: artifact.project_id,
        sourceResourceType: "artifact",
        sourceResourceId: sourceId,
      };
    }
    if (sourceType === "run_event") {
      const row = await this.db.query<{ event_type: string | null; summary: string | null; metadata_json: unknown; run_id: string; project_id: string | null; owner_user_id: string | null; visibility: string; access_level: string }>(
        `SELECT re.event_type, re.summary, re.metadata_json, re.run_id, r.project_id, r.owner_user_id, r.visibility, r.access_level
           FROM run_events re
           JOIN runs r ON r.space_id = re.space_id AND r.id = re.run_id
          WHERE re.space_id = $1 AND re.id = $2`,
        [spaceId, sourceId],
      );
      const event = row.rows[0];
      if (!event) throw new HttpError(404, "Run event not found");
      return {
        title: event.event_type ?? "Run event",
        // run_events carries the readable text in `summary` and structured
        // detail in `metadata_json`; prefer the former as the evidence excerpt.
        excerpt: excerptHead(event.summary?.trim() || JSON.stringify(event.metadata_json ?? {}), 4000),
        evidenceType: "event",
        ownerUserId: event.owner_user_id,
        visibility: event.visibility,
        accessLevel: event.access_level,
        projectId: event.project_id,
        sourceResourceType: "run",
        sourceResourceId: event.run_id,
      };
    }
    throw new HttpError(422, `Unsupported internal source_object_type: ${sourceType}`);
  }

  /**
   * Fetches an item's content for extraction/snapshot. Non-arXiv URLs keep the
   * existing single-fetch behavior. arXiv abs/html URLs resolve HTML-first
   * candidates (html -> pdf -> original URL) and pre-validate the HTML
   * rendition so the fetch can fall back to the PDF. A saved arXiv PDF address
   * is that PDF: it is fetched as written first. An address naming a version
   * (`v2`) only ever yields that version: a named PDF is that PDF or a
   * failure, never the unversioned page, file or another version. A PDF is
   * returned as bytes; its text is never extracted here.
   */
  private async fetchItemSourceContent(
    job: ExtractionJobRow,
    sourceUri: string,
  ): Promise<{
    response: SourceFetchResult;
    readerContent: StructuredReaderContent | null;
    contentMeta: Record<string, unknown>;
  } | { largePdf: LargePdf }> {
    const maxDownloadBytes = await this.maxDownloadBytes(job.space_id);
    const requested = stringValue(record(job.metadata_json).requested_by_user_id) !== undefined;
    const arxivRef = parseArxivReference(sourceUri);
    if (!arxivRef) {
      const response = await fetchSource(sourceUri, { maxDownloadBytes, beforeSend: this.assertSession, ...this.guardOption }).catch((error: unknown) => {
        if (requested && error instanceof LargePdfError) return error;
        throw error;
      });
      if (response instanceof LargePdfError) return { largePdf: { address: sourceUri, contentMeta: { fetched_url: response.finalUrl }, arxiv: null } };
      if (!response.ok) {
        throw new HttpError(502, `Failed to fetch source URL (${response.status})`);
      }
      return { response, readerContent: null, contentMeta: {fetched_url: response.finalUrl} };
    }

    const { version } = arxivRef, id = `${arxivRef.baseId}${version ?? ""}`;
    const isPdfAddress = /^https?:\/\/[^/]+\/pdf\//i.test(sourceUri);
    const candidates: Array<{ url: string; format: "html" | "pdf" | "auto" }> = version && isPdfAddress ? [] : [
      { url: arxivHtmlUrl(id), format: "html" },
      { url: arxivPdfUrl(id), format: "pdf" },
    ];
    if (isPdfAddress) {
      const same = candidates.findIndex((candidate) => candidate.url === sourceUri);
      if (same >= 0) candidates.splice(same, 1);
      candidates.unshift({ url: sourceUri, format: "pdf" });
    }
    if (!candidates.some((candidate) => candidate.url === sourceUri)) {
      candidates.push({ url: sourceUri, format: "auto" });
    }

    let lastError: unknown = null;
    let htmlFallbackReason: string | null = null;
    const named = version ? { base_id: arxivRef.baseId, version } : null;
    const metaOf = (url: string, finalUrl: string | undefined, format: string) => ({
      fetched_url: finalUrl,
      content_source_format: format,
      content_source_url: url,
      arxiv_id: arxivRef.baseId,
      ...(version ? { arxiv_version: version } : {}),
      ...(htmlFallbackReason
        ? { fallback_from: "html", fallback_reason: excerptHead(htmlFallbackReason, 300) }
        : {}),
    });
    for (const candidate of candidates) {
      await acquireArxivRequestSlot();
      try {
        const response = await fetchSource(candidate.url, { maxDownloadBytes, beforeSend: this.assertSession, ...this.guardOption });
        if (!response.ok) {
          throw new HttpError(502, `Failed to fetch source URL (${response.status})`);
        }
        // A named version is only that version when the address that finally answered says so.
        if (named && !namesArxivVersion(response.finalUrl, named)) {
          throw new HttpError(502, response.finalUrl && parseArxivReference(response.finalUrl) ? `arXiv answered for ${id} with another version` : `The address that answered for ${id} does not confirm it is that version`);
        }
        const format = candidate.format === "auto"
          ? (response.isPdf ? "pdf" : "html")
          : candidate.format;
        let readerContent: StructuredReaderContent | null = null;
        if (format === "html") {
          if (!response.isText || response.text === null) {
            throw new HttpError(415, `Unsupported source content type (${response.contentType ?? "unknown"})`);
          }
          // A candidate known to be HTML (the arXiv HTML rendition) is HTML; an
          // `auto` candidate is read by the syntax its response declares.
          readerContent = candidate.format === "html"
            ? extractStructuredReaderContent(response.text, candidate.url)
            : readerContentFromFetchedText(response.text, response.contentType, candidate.url);
          if (!readerContent.plain_text.trim()) {
            throw new HttpError(422, "HTML extraction produced no text");
          }
        } else {
          if (!response.isPdf || !response.bytes || !hasPdfHeader(response.bytes)) {
            throw new HttpError(415, `Unsupported source content type (${response.contentType ?? "unknown"})`);
          }
        }
        return {
          response,
          readerContent,
          contentMeta: metaOf(candidate.url, response.finalUrl, format),
        };
      } catch (error) {
        if (requested && error instanceof LargePdfError && candidate.format !== "html" && (!named || namesArxivVersion(error.finalUrl, named))) {
          return { largePdf: { address: candidate.url, contentMeta: metaOf(candidate.url, error.finalUrl, "pdf"), arxiv: named } };
        }
        lastError = error;
        if (htmlFallbackReason === null) {
          htmlFallbackReason = error instanceof Error ? error.message : String(error);
        }
      }
    }
    if (lastError instanceof Error) throw lastError;
    throw new HttpError(502, "Failed to fetch arXiv source content");
  }

  private async getItem(spaceId: string, itemId: string): Promise<SourceItemRow | null> {
    const result = await this.db.query<SourceItemRow>(
      `SELECT id, space_id, connection_id, source_uri, canonical_uri, source_external_id,
              title, excerpt, author, occurred_at, content_state, visibility, project_id
         FROM source_items
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [spaceId, itemId],
    );
    return result.rows[0] ?? null;
  }

  private async maxDownloadBytes(spaceId: string): Promise<number> {
    return (await new PgCustomSourceHandlerRepository(this.db, this.config).getRunnerSettingsForSpace(spaceId)).download_bytes_max;
  }

  private async enforceItemRetentionPolicy(
    spaceId: string,
    item: SourceItemRow,
    retention: "full_text" | "full_snapshot",
  ): Promise<void> {
    if (!item.connection_id) return;
    const result = await this.db.query<SourceConnectionRow>(
          `SELECT sc.*, c.connector_key
             FROM source_connections sc
             JOIN source_provider_connectors spc ON spc.id=sc.provider_connector_id
             JOIN source_connectors c ON c.id=spc.connector_id
            WHERE sc.space_id = $1 AND sc.id = $2 AND sc.deleted_at IS NULL`,
      [spaceId, item.connection_id],
    );
    const connection = result.rows[0]
      ? result.rows[0]
      : null;
    if (!connection) throw new HttpError(404, "Source connection not found");
    enforceSourceRetentionPolicy(normalizeSourceConnectionReadGovernance(connection).policy, retention);
  }

  private async getConnection(spaceId: string, connectionId: string, channelId: string | null = null): Promise<ConnectionWithConnectorRow> {
    const result = await this.db.query<ConnectionWithConnectorRow>(
      `SELECT sc.*, c.connector_key, p.provider_key, p.display_name AS provider_display_name,
              ${monitoringChannelControlClause('sc.space_id','ch.id')} AS monitoring_controlled,
              ch.id AS channel_id, ch.channel_type, ch.endpoint_url, ch.fetch_frequency,
              ch.schedule_rule_json,
              CASE WHEN ch.channel_type='search'
                THEN ss.compiled_provider_query_json
                ELSE ch.provider_query_json
              END AS provider_query_json
         FROM source_connections sc
         JOIN source_provider_connectors spc ON spc.id = sc.provider_connector_id
         JOIN source_providers p ON p.id = spc.provider_id
         JOIN source_connectors c ON c.id = spc.connector_id
         LEFT JOIN source_channels ch
           ON ch.source_connection_id = sc.id
          AND ch.status <> 'archived'
          AND ($3::varchar IS NULL OR ch.id = $3)
         LEFT JOIN source_search_specs ss
           ON ss.source_channel_id=ch.id AND ss.space_id=ch.space_id
        WHERE sc.space_id = $1
          AND sc.id = $2
          AND sc.deleted_at IS NULL
          AND c.status = 'active'`,
      [spaceId, connectionId, channelId],
    );
    const row = result.rows[0];
    if (!row) throw new HttpError(404, "Source connection not found");
    return row;
  }

  /**
   * Records the scan's cursor, watermark and last run. The next collection is
   * not set here: a channel topic's tick moved on when its scan was admitted
   * (`goals/channelTopics.ts`), and a scan now never moves it.
   */
  private async updateConnectionAfterScan(
    connection: ConnectionWithConnectorRow,
    cursor: ScanCursor,
    completedAt: string,
    succeeded = true,
  ): Promise<void> {
    if (!connection.channel_id) return;
    await recordChannelScanState(this.db, {
      channel: { id: connection.channel_id, space_id: connection.space_id, owner_user_id: connection.owner_user_id },
      lastRunAt: completedAt,
      // Only a successful scan ends the Channel's baseline (`channelScanSucceededSql`).
      ...(succeeded ? { succeededAt: completedAt } : {}),
      cursor: compactCursor(cursor) as Record<string, unknown>,
      ...(cursor.last_published_at ? { watermark: { value: cursor.last_published_at } } : {}),
      updatedAt: completedAt,
    });
  }

  /**
   * A channel's regular scan as a run of that channel (ADR 0040 `access/workRuns.ts`): items it created are what it
   * wrote, a scan that created none is a real no match, a failure fails it with a stable code (an HTTP status reads
   * `source_http_<status>`), and a stop by the work decision closes it `unverified`. Source backfill pages are an
   * independent authorization's work, not the channel's.
   */
  /**
   * A channel's own scan runs only on the work decision (ADR 0040), as the channel itself: active, its owner still in the
   * Space. Backfill pages and a Project monitoring's bounded pages stand on their own authorizations instead.
   */
  private async assertChannelScanAdmitted(job: ExtractionJobRow): Promise<void> {
    const channelId = (job.metadata_json as { source_channel_id?: unknown } | null)?.source_channel_id;
    if (typeof channelId !== "string" || isBackfillJob(job) || record(job.metadata_json).monitoring_operation_id) return;
    const { assertWorkCapability } = await import("../access/workSubjects.js");
    await assertWorkCapability(this.db, "source_channel", job.space_id, channelId, "execute");
  }

  /** The scan's run starts here, with the channel's configuration it scans (`recordChannelScanRun` ends it). */
  private async recordChannelScanStarted(job: ExtractionJobRow): Promise<void> {
    const channelId = (job.metadata_json as { source_channel_id?: unknown } | null)?.source_channel_id;
    if (typeof channelId !== "string" || isBackfillJob(job)) return;
    const createdBy = (job.metadata_json as { created_by?: unknown }).created_by;
    const { workRunStarted } = await import("../access/workRuns.js");
    await workRunStarted(this.db, { spaceId: job.space_id, category: "source_channel", itemId: channelId, trigger: createdBy === "source_goal_schedule" ? "scheduled" : "manual",
      runKey: `source_scan:${job.id}` });
  }

  private async recordChannelScanRun(job: ExtractionJobRow, failure: string | null, stopped = false): Promise<void> {
    const channelId = (job.metadata_json as { source_channel_id?: unknown } | null)?.source_channel_id;
    if (job.job_type !== "connection_scan" || typeof channelId !== "string" || isBackfillJob(job)) return;
    const createdBy = (job.metadata_json as { created_by?: unknown }).created_by;
    const code = failure === null ? null : /^\d{3}$/.test(failure) ? `source_http_${failure}` : /^[a-z][a-z0-9_.:-]{0,79}$/.test(failure) ? failure : "source_scan_failed";
    const { recordSafely, workRunFinished } = await import("../access/workRuns.js");
    await recordSafely(this.db, async () => {
      const created = failure || stopped ? 0 : Number((await this.db.query<{ n: number }>(`SELECT COALESCE(items_created,0)::int AS n FROM extraction_jobs WHERE id=$1 AND space_id=$2`, [job.id, job.space_id])).rows[0]?.n ?? 0);
      await workRunFinished(this.db, { spaceId: job.space_id, category: "source_channel", itemId: channelId, trigger: createdBy === "source_goal_schedule" ? "scheduled" : "manual",
        runKey: `source_scan:${job.id}`, outcome: stopped ? "unverified" : code ? "failed" : created > 0 ? "wrote" : "no_match", failureCode: code });
    });
  }

  private async recordFailedConnectionScan(job: ExtractionJobRow): Promise<void> {
    if (!job.connection_id) return;
    try {
      const connection = await this.getConnection(job.space_id, job.connection_id, stringValue(record(job.metadata_json).source_channel_id));
      await this.updateConnectionAfterScan(
        connection,
        scanCursor((await getSourceChannelScanTask(this.db, connection.channel_id ?? ""))?.metadata_json),
        new Date().toISOString(),
        false,
      );
    } catch {
      // Preserve the original extraction job failure.
    }
  }

  private async updateJobStats(
    job: ExtractionJobRow,
    input: { seen: number; created: number; updated: number; metadata: Record<string, unknown> },
  ): Promise<void> {
    await this.db.query(
      `UPDATE extraction_jobs
          SET items_seen = $3,
              items_created = $4,
              items_updated = $5,
              metadata_json = COALESCE(metadata_json, '{}'::jsonb) || $6::jsonb
        WHERE id = $1 AND space_id = $2`,
      [
        job.id,
        job.space_id,
        input.seen,
        input.created,
        input.updated,
        JSON.stringify(input.metadata),
      ],
    );
  }

  private async createSourceSnapshot(input: SourceSnapshotInput): Promise<string> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO source_snapshots (
         id, space_id, project_id, source_item_id, connection_id, snapshot_type, artifact_id,
         content_hash, source_uri, capture_method, trust_level, metadata_json,
         captured_at, created_at, updated_at, owner_user_id, visibility, access_level
       ) VALUES (
         $1, $2, COALESCE(
           (SELECT project_id FROM source_items WHERE space_id=$2::varchar AND id=$3::varchar),
           (SELECT project_id FROM source_connections WHERE space_id=$2::varchar AND id=$4::varchar)
         ), $3, $4, $5, $6,
         $7, $8, $9, $10, $11::jsonb,
         $12, $13, $14,
         COALESCE(
           (SELECT owner_user_id FROM source_items WHERE space_id = $15::varchar AND id = $16::varchar),
           (SELECT owner_user_id FROM source_connections WHERE space_id = $17::varchar AND id = $18::varchar)
         ),
         COALESCE(
           (SELECT visibility FROM source_items WHERE space_id = $19::varchar AND id = $20::varchar),
           (SELECT visibility FROM source_connections WHERE space_id = $21::varchar AND id = $22::varchar)
         ),
         COALESCE(
           (SELECT access_level FROM source_items WHERE space_id = $23::varchar AND id = $24::varchar),
           (SELECT access_level FROM source_connections WHERE space_id = $25::varchar AND id = $26::varchar)
         )
       )`,
      [
        id,
        input.spaceId,
        input.sourceItemId,
        input.connectionId,
        input.snapshotType,
        input.artifactId,
        input.contentHash,
        input.sourceUri,
        input.captureMethod,
        input.trustLevel,
        JSON.stringify(input.metadata),
        input.capturedAt,
        input.capturedAt,
        input.capturedAt,
        input.spaceId,
        input.sourceItemId,
        input.spaceId,
        input.connectionId,
        input.spaceId,
        input.sourceItemId,
        input.spaceId,
        input.connectionId,
        input.spaceId,
        input.sourceItemId,
        input.spaceId,
        input.connectionId,
      ],
    );
    if (input.sourceVisibility === "selected_users") await inheritContentAccessGrants(this.db, {
      spaceId: input.spaceId,
      sourceResourceType: input.sourceItemId ? "source_item" : "source_connection",
      sourceResourceId: input.sourceItemId ?? input.connectionId!,
      targetResourceType: "source_snapshot",
      targetResourceId: id,
      inheritedAt: input.capturedAt,
    });
    return id;
  }

  private async createExtractionJob(input: {
    spaceId: string;
    connectionId: string | null;
    sourceItemId: string | null;
    sourceSnapshotId: string | null;
    jobType: "extract_text" | "snapshot";
    metadata: Record<string, unknown>;
    createdAt: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO extraction_jobs (
         id, space_id, connection_id, source_item_id, source_snapshot_id,
         job_type, status, metadata_json, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7::jsonb, $8)`,
      [
        randomUUID(),
        input.spaceId,
        input.connectionId,
        input.sourceItemId,
        input.sourceSnapshotId,
        input.jobType,
        JSON.stringify(input.metadata),
        input.createdAt,
      ],
    );
  }

  private async hasActiveFollowUpJob(
    spaceId: string,
    sourceItemId: string,
    jobType: "extract_text" | "snapshot",
  ): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id
         FROM extraction_jobs
        WHERE space_id = $1
          AND source_item_id = $2
          AND job_type = $3
          AND status IN ('pending', 'running')
          AND NOT COALESCE(metadata_json->'stored_original' = 'true'::jsonb, false)
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [spaceId, sourceItemId, jobType],
    );
    return Boolean(result.rows[0]);
  }

  private isManualScan(job: ExtractionJobRow): boolean {
    return record(job.metadata_json).created_by === "manual_scan";
  }

  private async writeRawArtifact(
    spaceId: string,
    sourceItemId: string,
    sourceVisibility: string,
    title: string,
    input: { content: string | Uint8Array; mimeType: string },
  ): Promise<string> {
    const artifactId = randomUUID();
    const format = exportFormatForMime(input.mimeType);
    const relPath = join(spaceId, `${artifactId}.${format === "html" ? "raw" : format}`);
    const absPath = join(this.config.artifactStorageRoot, relPath);
    this.sessionSignal?.throwIfAborted();
    await mkdir(join(this.config.artifactStorageRoot, spaceId), { recursive: true });
    try {
      await writeFile(absPath, input.content, { encoding: "utf8", signal: this.sessionSignal });
    } catch (error) {
      await rm(absPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return this.insertRawArtifact(spaceId, sourceItemId, sourceVisibility, title, { artifactId, storagePath: relPath, mimeType: input.mimeType });
  }

  private async insertRawArtifact(
    spaceId: string,
    sourceItemId: string,
    sourceVisibility: string,
    title: string,
    file: { artifactId?: string; mimeType: string } & ({ storagePath: string } | { fileVersionId: string }),
  ): Promise<string> {
    const artifactId = file.artifactId ?? randomUUID(), format = exportFormatForMime(file.mimeType);
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO artifacts (
         id, space_id, artifact_type, title, content, storage_path, mime_type,
         exportable, export_formats_json, canonical_format, preview,
         created_at, updated_at, visibility, access_level, owner_user_id, trust_level, project_id, file_version_id
       ) VALUES (
         $1, $2, 'source_raw_snapshot', $3, NULL, $4, $5,
         false, $6::jsonb, $7, false,
         $8, $9,
         (SELECT visibility FROM source_items WHERE space_id = $10::varchar AND id = $11::varchar),
         (SELECT access_level FROM source_items WHERE space_id = $12::varchar AND id = $13::varchar),
         (SELECT owner_user_id FROM source_items WHERE space_id = $14::varchar AND id = $15::varchar),
         'medium',
         (SELECT project_id FROM source_items WHERE space_id = $10::varchar AND id = $11::varchar),
         $16
       )`,
      [
        artifactId,
        spaceId,
        excerptHead(title, 512),
        "storagePath" in file ? file.storagePath : null,
        file.mimeType,
        JSON.stringify([format]),
        format,
        now,
        now,
        spaceId,
        sourceItemId,
        spaceId,
        sourceItemId,
        spaceId,
        sourceItemId,
        "fileVersionId" in file ? file.fileVersionId : null,
      ],
    );
    if (sourceVisibility === "selected_users") await inheritContentAccessGrants(this.db, {
      spaceId,
      sourceResourceType: "source_item",
      sourceResourceId: sourceItemId,
      targetResourceType: "artifact",
      targetResourceId: artifactId,
      inheritedAt: now,
    });
    return artifactId;
  }

  /** Text responses only: a PDF is saved as an original and never reaches here (`savePdfOriginal`). */
  private readerContentFromFetched(
    response: SourceFetchResult,
    sourceUri: string,
  ): StructuredReaderContent {
    if (response.isText && response.text !== null) {
      // HTML, Markdown and plain text each by the syntax the response declares.
      return readerContentFromFetchedText(response.text, response.contentType, sourceUri);
    }
    throw new HttpError(415, `Unsupported source content type (${response.contentType ?? "unknown"})`);
  }

  private rawContentFromFetched(
    response: SourceFetchResult,
  ): { content: string | Uint8Array; mimeType: string } {
    if (response.isText && response.text !== null) {
      return { content: response.text, mimeType: response.contentType ?? "text/html" };
    }
    if (response.bytes) {
      return { content: response.bytes, mimeType: response.contentType ?? "application/octet-stream" };
    }
    throw new HttpError(415, `Unsupported source content type (${response.contentType ?? "unknown"})`);
  }

  private async reindexItemForRetrieval(spaceId: string, itemId: string, trigger: string): Promise<void> {
    await reindexSourceItemAndEvidenceForRetrieval(this.db, { spaceId, itemId, trigger }).catch((error) => {
      process.stderr.write(
        `[source.retrieval] item reindex failed (${itemId}): ${String((error as Error)?.message ?? error)}\n`,
      );
    });
  }

  private async reindexEvidenceForRetrieval(spaceId: string, evidenceId: string, trigger: string): Promise<void> {
    await reindexExtractedEvidenceAndParentForRetrieval(this.db, { spaceId, evidenceId, trigger }).catch((error) => {
      process.stderr.write(
        `[source.retrieval] evidence reindex failed (${evidenceId}): ${String((error as Error)?.message ?? error)}\n`,
      );
    });
  }
}

function backfillMaxItems(metadata: unknown): number {
  const window = record(record(metadata).window);
  const value = Number(window.page_size ?? window.remaining_items ?? window.max_items ?? 100);
  return Number.isInteger(value) ? Math.min(100, Math.max(1, value)) : 100;
}

/** An item's own body: its link's first fetch, its text, or its archive. */
function isBodyFetch(job: ExtractionJobRow): boolean {
  return job.job_type === "manual_url" || job.job_type === "extract_text" || job.job_type === "snapshot";
}

function isBackfillJob(job: ExtractionJobRow): boolean {
  const metadata = record(job.metadata_json);
  return Boolean(stringValue(metadata.source_backfill_plan_id));
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function exportFormatForMime(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(";")[0]?.trim();
  if (normalized === "application/pdf") return "pdf";
  if (normalized === "text/html" || normalized === "application/xhtml+xml") return "html";
  if (normalized === "application/json") return "json";
  if (normalized?.endsWith("+xml") || normalized === "application/xml") return "xml";
  if (normalized?.startsWith("text/")) return "txt";
  return "bin";
}

function scanCursor(configJson: unknown): ScanCursor {
  const metadata = record(configJson);
  const cursor = record(metadata.cursor ?? metadata.scan_cursor);
  return {
    etag: stringValue(cursor.etag),
    last_modified: stringValue(cursor.last_modified),
    last_guid: stringValue(cursor.last_guid),
    last_published_at: stringValue(cursor.last_published_at),
    overlap_hours: nonNegativeNumber(cursor.overlap_hours),
  };
}

function compactCursor(cursor: ScanCursor): ScanCursor {
  const out: ScanCursor = {};
  if (cursor.etag) out.etag = cursor.etag;
  if (cursor.last_modified) out.last_modified = cursor.last_modified;
  if (cursor.last_guid) out.last_guid = cursor.last_guid;
  if (cursor.last_published_at) out.last_published_at = cursor.last_published_at;
  if (cursor.overlap_hours !== undefined) out.overlap_hours = cursor.overlap_hours;
  return out;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function safeNormalizeUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    return normalizeUrl(value);
  } catch {
    return null;
  }
}

function normalizeDoi(value: string | undefined): string | null {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//, "")
    .replace(/^doi:/, "");
  return normalized || null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
