import {randomUUID} from 'node:crypto';
import type {z} from 'zod';
import type {ServerConfig} from '../../config.js';
import {HttpError, type Queryable} from '../routeUtils/common.js';
import {resolveAgentActorId} from '../../db/actorResolver.js';
import {PgRunRepository, type RunRecord} from '../runs/repository.js';
import {redactSecretPatterns} from '../runs/evidenceRedaction.js';
import type {SystemActionDispatchContext} from '../systemActions/gateway.js';
import {pluginRoleAgentRefusal} from '../plugins/agentRoleAdmission.js';
import {managedExecutionPolicyFromContract} from '../policy/managedExecutionPolicy.js';
import {assertProjectReadable} from '../projects/access.js';
import {hasEgressRestrictedPluginRead, holdsRestrictedOrdinarySource, readRunContextTaint} from '../runs/contextTaint.js';
import {readerContentFromFetchedText} from './contentParsing.js';
import {extractPdfReaderContent} from './pdfExtract.js';
import {fetchSource} from './sourceFetch.js';
import {evidenceAttempt, publicEvidenceUrl, publicReadReceiptSchema} from './webOriginal.js';

const action = 'project.reading.read_public';

export async function readPublicOriginal(db: Queryable, config: ServerConfig, run: RunRecord, input: {url: string; offset?: number}, context: SystemActionDispatchContext) {
  const {space_id: space, project_id: project, instructed_by_user_id: user, agent_id: agent} = run;
  const requestedUrl = publicEvidenceUrl(input.url);
  if (!requestedUrl) throw new HttpError(422, 'Use a public HTTP(S) URL without credentials');
  const scheduled = run.trigger_origin === 'automation'
    && managedExecutionPolicyFromContract(run.contract_snapshot_json)?.managed_execution === 'phd_search';
  if (run.status !== 'running' || !project || !user || !agent || run.delegation_id
    || (run.trigger_origin !== 'manual' && !scheduled)) {
    throw new HttpError(403, 'An admitted Project search Run is required');
  }
  const attempt = await evidenceAttempt(db, space, run.id);
  if (!attempt) throw new HttpError(403, 'The Run attempt is no longer active');

  const assertAdmission = async () => {
    const current = await evidenceAttempt(db, space, run.id);
    if (!current || current.attempt_number !== attempt.attempt_number || current.launch_id !== attempt.launch_id) {
      throw new HttpError(403, 'The Run attempt is no longer active');
    }
    await assertProjectReadable(db, space, project, user);
    const taint = await readRunContextTaint(db, space, run.id);
    const role = await db.query<{source_role_id: string}>(
      "SELECT source_role_id FROM agents WHERE space_id=$1 AND id=$2 AND status='active'", [space, agent],
    );
    if (role.rows[0]?.source_role_id !== 'phd_application.assistant'
      || await pluginRoleAgentRefusal(db, config, run, role.rows[0].source_role_id) || hasEgressRestrictedPluginRead(taint)
      || holdsRestrictedOrdinarySource(taint, user)) {
      throw new HttpError(403, 'Public original read is no longer authorized');
    }
  };
  await assertAdmission();

  const response = await fetchSource(requestedUrl, {
    maxDownloadBytes: 5 * 1024 * 1024,
    timeoutMs: 20_000,
    beforeSend: async url => {
      if (!publicEvidenceUrl(url.href)) throw new HttpError(422, 'Redirect does not lead to a public evidence URL');
      await assertAdmission();
    },
  });
  const url = response.finalUrl && publicEvidenceUrl(response.finalUrl);
  if (!response.ok || !url || response.status === 206) throw new HttpError(422, 'Could not read the full public original');
  const capturedAt = new Date().toISOString();
  const document = response.text !== null ? readerContentFromFetchedText(response.text, response.contentType, url)
    : response.isPdf && response.bytes ? await extractPdfReaderContent(response.bytes, url) : null;
  const body = redactSecretPatterns((document?.plain_text ?? '').replace(/[\u0000\uD800-\uDFFF]/gu, '\uFFFD'));
  // Offsets address the redacted body. Keep complete UTF-16 pairs at both ends.
  const insidePair = (index: number) => body.charCodeAt(index) >= 0xdc00 && body.charCodeAt(index) <= 0xdfff;
  const requestedOffset = input.offset ?? 0;
  const offset = requestedOffset + Number(insidePair(requestedOffset));
  const limit = offset + 12000;
  const end = limit - Number(insidePair(limit));
  const text = body.slice(offset, end);
  if (!text.trim()) throw new HttpError(422, 'The public page did not return readable original text');
  await assertAdmission();
  const receipt = {...attempt, id: randomUUID(), url, requested_url: requestedUrl, captured_at: capturedAt, text};
  const recorded = await recordPublicOriginal(db, run, agent, context, receipt);
  const persisted = publicReadReceiptSchema.safeParse(recorded);
  if (!persisted.success || persisted.data.id !== receipt.id || persisted.data.text !== text
    || persisted.data.url !== url || persisted.data.requested_url !== requestedUrl
    || persisted.data.captured_at !== capturedAt || persisted.data.attempt_number !== attempt.attempt_number
    || persisted.data.launch_id !== attempt.launch_id) {
    throw new HttpError(409, 'The public original receipt could not be verified');
  }
  await assertAdmission();
  return {
    modelResult: {ok: true, tool: action, text: persisted.data.text, requested_url: persisted.data.requested_url,
      original_evidence: {ref: persisted.data.id, url: persisted.data.url, captured_at: persisted.data.captured_at},
      next_offset: end < body.length && end <= 120000 ? end : null,
      truncated: end < body.length},
    summary: {tool_name: action, ok: true},
  };
}

async function recordPublicOriginal(
  db: Queryable, run: RunRecord, agent: string, context: SystemActionDispatchContext,
  receipt: z.infer<typeof publicReadReceiptSchema>,
): Promise<unknown> {
  try {
    const event = await new PgRunRepository(db).appendRunEvent({
      run_id: run.id, space_id: run.space_id, attempt_number: receipt.attempt_number,
      event_type: 'action_completed', status: 'succeeded',
      actor_id: await resolveAgentActorId(db, run.space_id, agent),
      metadata_json: {action_id: action, action_version: 1, tool_call_id: context.idempotency_key,
        instructed_by_user_id: run.instructed_by_user_id, policy_decision_record_id: context.policy_decision?.policy_decision_record_id,
        tool_name: action, ok: true, public_original_read: receipt},
    });
    if (event) {
      const {rows: [stored]} = await db.query<{receipt: unknown}>(
        "SELECT metadata_json->'public_original_read' AS receipt FROM run_events WHERE space_id=$1 AND run_id=$2 AND id=$3",
        [run.space_id, run.id, event.id],
      );
      return stored?.receipt;
    }
  } catch {
    // PostgreSQL error details may include the event payload.
  }
  throw new HttpError(409, 'The public original receipt could not be recorded');
}
