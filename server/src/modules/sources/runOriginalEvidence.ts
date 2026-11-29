import type {OperationActor} from '@rainver/protocol';
import type {ServerConfig} from '../../config.js';
import {projectReaderIds} from '../projects/access.js';
import {HttpError, type Queryable} from '../routeUtils/common.js';
import {PgRunRepository} from '../runs/repository.js';
import {currentWebOriginal, evidenceAttempt, originalReadDigest, originalReadReceiptSchema, publicEvidenceUrl, publicReadReceiptSchema} from './webOriginal.js';
import {ProjectReadingTools} from './projectReadingTools.js';

/** Only successful server-dispatched reads can be spent as evidence. */
export async function runOriginalEvidence(db: Queryable, config: ServerConfig, actor: OperationActor, project: string, refs: string[]) {
  const resolved = new Map<string, {url: string; requested_url?: string; text: string; captured_at: string}>();
  if (!refs.length || actor.principal.kind !== 'agent' || !actor.run_id) return resolved;
  const run = await new PgRunRepository(db).getRun(actor.space_id, actor.run_id);
  if (!run || run.project_id !== project || run.status !== 'running'
    || run.agent_id !== actor.agent_id || run.instructed_by_user_id !== actor.on_behalf_of_user_id) return resolved;
  const attempt = await evidenceAttempt(db, actor.space_id, run.id);
  if (!attempt) return resolved;
  const {rows} = await db.query<{receipt: unknown; public_receipt: unknown}>(`
    SELECT metadata_json->'original_read' AS receipt, metadata_json->'public_original_read' AS public_receipt FROM run_events
    WHERE space_id=$1 AND run_id=$2 AND event_type='action_completed' AND status='succeeded'
      AND attempt_number=$4
      AND metadata_json->>'ok'='true'
      AND ((metadata_json->>'action_id'='project.reading.read' AND metadata_json #>> '{original_read,id}'=ANY($3::text[]))
        OR (metadata_json->>'action_id'='project.reading.read_public' AND metadata_json #>> '{public_original_read,id}'=ANY($3::text[])))`, [actor.space_id, run.id, refs, attempt.attempt_number]);
  const readers = await projectReaderIds(db, actor.space_id, project);
  const reading = new ProjectReadingTools(db, config, run);
  async function loadOriginal(receipt: {item_id: string; snapshot_id: string}) {
    try {
      const doc = await reading.document(receipt.item_id, receipt.snapshot_id);
      const origin = await currentWebOriginal(db, actor.space_id, readers, receipt.item_id, receipt.snapshot_id, doc.artifact_id);
      if (origin) return {doc, origin};
    } catch (error) {
      if (!(error instanceof HttpError) || ![403, 404].includes(error.statusCode)) throw error;
    }
  }
  const checked = new Map<string, Awaited<ReturnType<typeof loadOriginal>>>();
  for (const row of rows) {
    if (row.public_receipt) {
      const parsed = publicReadReceiptSchema.safeParse(row.public_receipt);
      if (!parsed.success) continue;
      const {id, url, requested_url, text, captured_at, attempt_number, launch_id} = parsed.data;
      if (attempt_number !== attempt.attempt_number || launch_id !== attempt.launch_id
        || publicEvidenceUrl(url) !== url || publicEvidenceUrl(requested_url) !== requested_url) continue;
      resolved.set(id, {url, requested_url, text, captured_at});
      continue;
    }
    const parsed = originalReadReceiptSchema.safeParse(row.receipt);
    if (!parsed.success) continue;
    const receipt = parsed.data;
    if (receipt.attempt_number !== attempt.attempt_number || receipt.launch_id !== attempt.launch_id) continue;
    const key = JSON.stringify([receipt.item_id, receipt.snapshot_id]);
    if (!checked.has(key)) checked.set(key, await loadOriginal(receipt));
    const original = checked.get(key);
    if (!original) continue;
    const {doc, origin} = original;
    const slice = doc.plain_text.slice(receipt.offset, receipt.offset + receipt.limit);
    if (doc.artifact_id !== receipt.artifact_id || origin.content_hash !== receipt.content_hash
      || originalReadDigest(slice) !== receipt.slice_hash) continue;
    resolved.set(receipt.id, {url: origin.url, requested_url: publicEvidenceUrl(origin.requested_url), text: slice, captured_at: origin.captured_at});
  }
  return resolved;
}
