import {createHash, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {redactSecretPatterns} from '../runs/evidenceRedaction.js';
import {runToolRequest} from '../runs/runToolRequest.js';
import type {Queryable} from '../routeUtils/common.js';
import {sourceItemContentReadableInFull} from '../access/contentRowAccess.js';
import {supersededByPdfSql} from './pdfOriginals.js';
import {sharedOriginalVersions} from './retainedOriginals.js';

export const originalReadReceiptSchema = z.object({
  id: z.string().uuid(),
  item_id: z.string(),
  snapshot_id: z.string(),
  artifact_id: z.string(),
  content_hash: z.string(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive().max(12000),
  slice_hash: z.string(),
  attempt_number: z.number().int().positive(),
  launch_id: z.string().nullable(),
}).strict();

type Receipt = z.infer<typeof originalReadReceiptSchema>;
export const publicReadReceiptSchema = z.object({
  id: z.string().uuid(),
  url: z.string().max(2000),
  requested_url: z.string().max(2000),
  captured_at: z.string().datetime(),
  text: z.string().min(1).max(12000),
  attempt_number: z.number().int().positive(),
  launch_id: z.string().nullable(),
}).strict();

export const originalReadDigest = (text: string) => createHash('sha256').update(text).digest('hex');

export async function evidenceAttempt(db: Queryable, spaceId: string, runId: string) {
  const {rows: [attempt]} = await db.query<{attempt_number: number; launch_id: string | null; status: string}>(`
    SELECT a.attempt_number,a.launch_id,a.status FROM run_attempts a
    JOIN runs r ON r.space_id=a.space_id AND r.id=a.run_id
    WHERE a.space_id=$1 AND a.run_id=$2 AND r.status='running' ORDER BY a.attempt_number DESC LIMIT 1`, [spaceId, runId]);
  const caller = runToolRequest()?.launchId;
  if (attempt?.status !== 'running' || (caller && caller !== attempt.launch_id)) return;
  return {attempt_number: attempt.attempt_number, launch_id: attempt.launch_id};
}

export function originalReadReceipt(
  original: Omit<Receipt, 'id' | 'offset' | 'limit' | 'slice_hash'>,
  text: string, offset: number, limit: number,
) {
  return {...original, id: randomUUID(), offset, limit, slice_hash: originalReadDigest(text)};
}

/** The retained document must come from a successful web extraction and still
 * be the item's current original. Source discovery, submitted text and
 * analyses do not qualify. Text taken later from a saved PDF is as old as the
 * fetch that saved the PDF. */
export async function currentWebOriginal(db: Queryable, spaceId: string, audience: string[], item: string, snapshot: string, artifact: string | null) {
  if (!artifact) return;
  const {rows: [origin]} = await db.query<{url: string; requested_url: string; captured_at: Date | string; content_hash: string}>(`
    SELECT s.metadata_json->>'fetched_url' AS url,s.source_uri AS requested_url,COALESCE(raw.captured_at,s.captured_at) AS captured_at,s.content_hash
    FROM source_snapshots s JOIN source_items i ON i.space_id=s.space_id AND i.id=s.source_item_id
    JOIN extraction_jobs j ON j.space_id=s.space_id AND j.source_item_id=i.id AND j.id=s.metadata_json->>'job_id'
    LEFT JOIN source_connections c ON c.space_id=i.space_id AND c.id=i.connection_id
    LEFT JOIN source_snapshots raw ON raw.space_id=s.space_id AND raw.source_item_id=i.id AND raw.id=s.metadata_json->>'raw_source_snapshot_id'
    WHERE s.space_id=$1 AND i.id=$2 AND s.id=$3 AND i.extracted_artifact_id=$4 AND s.artifact_id=$4
      AND i.deleted_at IS NULL AND s.snapshot_type='extracted' AND s.reading_role IS DISTINCT FROM 'analysis'
      AND j.status='succeeded' AND j.job_type IN ('extract_text','snapshot')
      AND (i.connection_id IS NULL OR (c.id IS NOT NULL AND c.credential_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM extraction_jobs later
        WHERE later.space_id=j.space_id AND later.source_item_id=i.id AND later.job_type IN ('extract_text','snapshot')
          AND later.status IN ('succeeded','failed') AND later.created_at>j.created_at
          AND later.source_snapshot_id IS DISTINCT FROM s.id)
      AND COALESCE(raw.captured_at,s.captured_at) BETWEEN now()-interval '24 hours' AND now()
      AND NOT EXISTS (SELECT 1 FROM source_snapshots newer
        WHERE newer.space_id=s.space_id AND newer.source_item_id=i.id
          AND newer.snapshot_type='extracted' AND newer.captured_at>s.captured_at)
      AND NOT ${supersededByPdfSql('s.space_id', 's.source_item_id', 's.artifact_id')}`,
    [spaceId, item, snapshot, artifact]);
  if (!origin?.url || !origin.content_hash) return;
  const url = publicEvidenceUrl(origin.url);
  if (!url || !publicEvidenceUrl(origin.requested_url)) return;
  for (const userId of audience) {
    if (!await sourceItemContentReadableInFull(db, {spaceId, userId}, item, false)) return;
  }
  const [visible] = await sharedOriginalVersions(db, spaceId, audience, {snapshotIds: [snapshot], includeText: false});
  if (visible?.artifact_id !== artifact || visible.content_hash !== origin.content_hash) return;
  return {...origin, url, captured_at: new Date(origin.captured_at).toISOString()};
}

export function publicEvidenceUrl(value: string) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 2000) return;
    // Public vacancy identifiers and filters are valid. Refuse recognized
    // credential, session and presigned-URL parameters, including on redirects.
    for (const key of url.searchParams.keys()) {
      if (/token|secret|passw|credential|signature|session|authorization|api[_-]?key/i.test(key)
        || /^(?:auth|key|api[_-]?key|sig|code|jwt|samlresponse|sid|rlkey|ticket|access[_-]?key|x-amz-.*|x-goog-.*)$/i.test(key)) return;
    }
    url.hash = '';
    if (redactSecretPatterns(url.href) === url.href) return url.href;
  } catch {
    return;
  }
}
