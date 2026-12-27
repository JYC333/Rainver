import { randomUUID } from "node:crypto";
import { HttpError, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { STORED_TEXT_JOB_SQL, withTextRequesterSql } from "./extractionJobScope.js";

/** Kept with a job that found no text in the file, so that its state can be told from another failure. */
export const PDF_WITHOUT_TEXT = "This PDF has no extractable text; it may be a scan";

/** This person may read this very version of the item now: the item, that snapshot and its file. 404 otherwise. */
export async function assertPdfVersionReadable(db: Queryable, identity: SpaceUserIdentity, itemId: string, snapshotId: string): Promise<void> {
  const { assertDocumentReadable } = await import("../reader/documentAccess.js");
  await assertDocumentReadable(db, identity, "source_item", itemId);
  await assertDocumentReadable(db, identity, "source_snapshot", snapshotId);
}

/** `assertPdfVersionReadable` as an answer; a failure that is not a refusal still throws. */
export async function pdfVersionReadable(db: Queryable, identity: SpaceUserIdentity, itemId: string, snapshotId: string): Promise<boolean> {
  try {
    await assertPdfVersionReadable(db, identity, itemId, snapshotId);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return false;
    throw error;
  }
}

/**
 * The one job taking the text of one saved version from its stored file, for this person, who must be able to read that
 * version. A request for a version whose job is still open joins it; the item lock keeps concurrent requests to one job.
 */
export async function queueStoredPdfText(
  db: Queryable, input: { identity: SpaceUserIdentity; itemId: string; snapshotId: string; source: string; followups?: unknown[] },
): Promise<string> {
  const { identity: { spaceId, userId }, itemId, snapshotId } = input, followups = JSON.stringify(input.followups ?? []);
  return withQueryableTransaction(db, async (tx) => {
    const item = await tx.query("SELECT id FROM source_items WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE", [spaceId, itemId]);
    if (!item.rows[0]) throw new HttpError(404, "Source item not found");
    await assertPdfVersionReadable(tx, input.identity, itemId, snapshotId);
    const joined = await tx.query<{ id: string }>(
      `UPDATE extraction_jobs SET metadata_json=${withTextRequesterSql("$4")}||CASE WHEN $5::jsonb='[]'::jsonb THEN '{}'::jsonb ELSE jsonb_build_object(
          'source_post_processing_followups',COALESCE(metadata_json->'source_post_processing_followups','[]'::jsonb)||$5::jsonb) END
        WHERE status IN ('pending','running') AND id=(SELECT id FROM extraction_jobs WHERE space_id=$1 AND source_item_id=$2 AND status IN ('pending','running')
          AND metadata_json->>'original_snapshot_id'=$3 AND ${STORED_TEXT_JOB_SQL} ORDER BY created_at,id LIMIT 1) RETURNING id`,
      [spaceId, itemId, snapshotId, userId, followups]);
    if (joined.rows[0]) return joined.rows[0].id;
    const id = randomUUID();
    await tx.query(
      `INSERT INTO extraction_jobs(id,space_id,connection_id,source_item_id,job_type,status,metadata_json,created_at)
       SELECT $3,i.space_id,i.connection_id,i.id,'extract_text','pending',$4::jsonb,now() FROM source_items i WHERE i.space_id=$1 AND i.id=$2`,
      [spaceId, itemId, id, JSON.stringify({
        text_requested: true, stored_original: true, original_snapshot_id: snapshotId, text_requesters: [userId], source: input.source,
        ...(input.followups?.length ? { source_post_processing_followups: input.followups } : {}),
      })]);
    return id;
  });
}
