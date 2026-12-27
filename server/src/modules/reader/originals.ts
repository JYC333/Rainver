import type { ReaderPdfOriginal } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, dateIso, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { ITEM_FETCH_JOB_SQL, STORED_TEXT_JOB_SQL } from "../sources/extractionJobScope.js";
import { admitToCapture, authorizeSourceItemFile, type OpenedPdf } from "../sources/originalFiles.js";
import { currentPdfOriginal, openStoredPdf, pdfOriginalOfSnapshot, pdfTextFailure, pdfTextOfRaw, type PdfOriginalVersion } from "../sources/pdfOriginals.js";
import { assertArtifactReadable, assertDocumentReadable } from "./documentAccess.js";

const settling = (status: string | null) => status === "pending" || status === "running" ? "pending" : status === "failed" ? "failed" : "idle";

/**
 * The saved PDF of a Source item, for reading in Rainver. It never needs extracted text. Every call proves the item
 * and the exact version again through the Reader's own gate (full content decision, Source consent, the snapshot's and
 * its Artifact's access). Viewing is not exporting: the raw Artifact stays `exportable=false`.
 */
export class ReaderPdfOriginals {
  constructor(private readonly db: Queryable, private readonly config: Pick<ServerConfig, "artifactStorageRoot" | "sandboxRoot">) {}

  /** The current original, or the one a named version (a PDF capture or a text taken from it) belongs to. */
  async describe(identity: SpaceUserIdentity, itemId: string, snapshotId: string | null): Promise<ReaderPdfOriginal> {
    await assertDocumentReadable(this.db, identity, "source_item", itemId);
    const current = await currentPdfOriginal(this.db, identity.spaceId, itemId);
    let version: PdfOriginalVersion | null = current;
    if (snapshotId) {
      await assertDocumentReadable(this.db, identity, "source_snapshot", snapshotId);
      version = await pdfOriginalOfSnapshot(this.db, identity.spaceId, itemId, snapshotId);
      if (!version) throw new HttpError(404, "Version not found or not accessible");
      await assertDocumentReadable(this.db, identity, "source_snapshot", version.snapshot_id);
    } else if (version && !(await this.readable(identity, version.snapshot_id))) version = null;
    const latestFetch = (only: string) => `(SELECT extraction_jobs.status FROM extraction_jobs
      WHERE extraction_jobs.space_id=i.space_id AND extraction_jobs.source_item_id=i.id
        AND extraction_jobs.job_type IN ('manual_url','extract_text','snapshot') AND ${ITEM_FETCH_JOB_SQL} ${only}
      ORDER BY extraction_jobs.created_at DESC, extraction_jobs.id DESC LIMIT 1)`;
    const row = (await this.db.query<{ title: string; shown_artifact: string | null; shown_snapshot: string | null; taking_text: boolean; text_job: string | null; any_job: string | null }>(
      `SELECT i.title, i.extracted_artifact_id AS shown_artifact,
              (SELECT s.id FROM source_snapshots s WHERE s.space_id=i.space_id AND s.source_item_id=i.id AND s.artifact_id=i.extracted_artifact_id
                ORDER BY s.captured_at DESC, s.id DESC LIMIT 1) AS shown_snapshot,
              EXISTS(SELECT 1 FROM extraction_jobs WHERE extraction_jobs.space_id=i.space_id AND extraction_jobs.source_item_id=i.id
                AND extraction_jobs.status IN ('pending','running') AND extraction_jobs.metadata_json->>'original_snapshot_id'=$3 AND ${STORED_TEXT_JOB_SQL}) AS taking_text,
              ${latestFetch("AND extraction_jobs.metadata_json->'text_requested'='true'::jsonb")} AS text_job, ${latestFetch("")} AS any_job
         FROM source_items i WHERE i.space_id=$1 AND i.id=$2 AND i.deleted_at IS NULL`,
      [identity.spaceId, itemId, version?.snapshot_id ?? null],
    )).rows[0];
    if (!row) throw new HttpError(404, "Document not found");
    const isCurrent = version !== null && version.snapshot_id === current?.snapshot_id;
    const found = version && await pdfTextOfRaw(this.db, identity.spaceId, itemId, version.snapshot_id);
    const own = found && await this.readable(identity, found.id) ? found : null;
    // Text of another version is offered only to someone who can open it.
    const otherText = row.shown_artifact !== null && row.shown_artifact !== own?.artifact_id
      && await this.readable(identity, row.shown_snapshot, row.shown_artifact);
    // A fetch under way brings the current version; taking a saved version's text is that version's; and a failure stays with the version it was about.
    const text = own ? "current"
      : row.taking_text || (isCurrent || !version) && settling(row.text_job) === "pending" ? "pending"
      : version ? (await pdfTextFailure(this.db, identity.spaceId, itemId, version.snapshot_id) !== null ? "failed" : otherText ? "other_version" : "none")
      : settling(row.text_job) === "failed" ? "failed" : otherText ? "other_version" : "none";
    return {
      original: version && {
        snapshot_id: version.snapshot_id, title: row.title, captured_at: dateIso(version.captured_at)!, is_current: isCurrent,
        file_version_id: version.file_version_id,
      },
      text, text_snapshot_id: own?.id ?? null, other_text: otherText, fetch: settling(row.any_job),
    };
  }

  /** The PDF a raw capture's Artifact holds, through the very same gate as its item and version. Null: no such capture. */
  async openCapturedArtifact(identity: SpaceUserIdentity, artifactId: string): Promise<OpenedPdf | null> {
    const capture = (await this.db.query<{ item_id: string; snapshot_id: string }>(
      `SELECT source_item_id AS item_id, id AS snapshot_id FROM source_snapshots
        WHERE space_id=$1 AND artifact_id=$2 AND snapshot_type='raw' AND source_item_id IS NOT NULL ORDER BY captured_at DESC, id DESC LIMIT 1`,
      [identity.spaceId, artifactId],
    )).rows[0];
    return capture ? this.open(identity, capture.item_id, capture.snapshot_id) : null;
  }

  /**
   * One named version. The item must still show its file: a version from before the item's use of it, or of a file the
   * item no longer uses, is not found. A file that is gone (410) or no longer that version (422) says so.
   */
  async open(identity: SpaceUserIdentity, itemId: string, snapshotId: string): Promise<OpenedPdf> {
    const reader = { ...identity, includeOversight: true }, admission = await admitToCapture(this.db, reader, itemId, snapshotId);
    const version = await pdfOriginalOfSnapshot(this.db, identity.spaceId, itemId, snapshotId);
    if (!version || version.snapshot_id !== snapshotId) throw new HttpError(404, "Version not found or not accessible");
    if (!version.file_version_id) return { outside: await openStoredPdf(this.config, version) };
    const authorized = await authorizeSourceItemFile(this.db, reader, itemId, version.file_version_id, admission);
    if (!authorized) throw new HttpError(404, "Version not found or not accessible");
    return { authorized };
  }

  /** A snapshot under its whole gate, its file's included; `artifactId` alone when no snapshot holds that body. */
  private async readable(identity: SpaceUserIdentity, snapshotId: string | null, artifactId?: string): Promise<boolean> {
    try {
      if (snapshotId) await assertDocumentReadable(this.db, identity, "source_snapshot", snapshotId);
      else await assertArtifactReadable(this.db, identity, artifactId!, "Document not found", null);
      return true;
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) return false;
      throw error;
    }
  }
}
