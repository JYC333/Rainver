import { noteAgentReadableIds } from "../access/noteAgentPrivacy.js";
import { z } from 'zod';
import { PLUGIN_NOTE_DRAFT_INPUTS_MAX, PLUGIN_NOTE_DRAFT_INSTRUCTION_MAX, type OperationActor } from '@rainver/protocol';
import { HttpError, objectValue, optionalString, type Queryable } from '../routeUtils/common.js';
import { readNoteRevision } from '../knowledge/noteRevisionService.js';
import { assertProjectReadable } from '../projects/access.js';
import { contentRowDecision } from '../access/contentRowAccess.js';
import { readPluginReference } from './referenceAccess.js';
import { lineageConnectionsById } from "../retrieval/objectLineageRead.js";
import { loadSourcePolicySnapshots, loadViewerSpaceRole, sourcePolicyAllowsRead } from '../retrieval/sourcePolicy.js';

/**
 * `notes.draft`: a person's private generated Note draft (OFFICIAL_OPTIONAL_MODULES
 * "Generated drafts"). The plugin names pinned Note revisions and a request; the host
 * queues one private ProviderTask Run of the person, reads the revisions only when the
 * worker builds the prompt (after rechecking them), saves the model's draft on the Run,
 * and later writes it once through Knowledge's own Note operations into a Note only the
 * person reads, which inherits the inputs' Source lineage. The plugin never handles Note
 * text here; the Run is the draft's store.
 */
export const NOTE_DRAFT_CAPABILITY = 'plugin_note_draft';
/** Provider task policy name; also the metering task. */
export const NOTE_DRAFT_TASK = 'plugin_note_draft';
export const InputRef = z.object({note_id: z.string().min(1).max(64), version: z.number().int().positive()}).strict();
export const Frozen = z.object({
  plugin_id: z.string(), project_id: z.string(),
  inputs: z.array(InputRef).min(1).max(PLUGIN_NOTE_DRAFT_INPUTS_MAX),
  instruction: z.string().min(1).max(PLUGIN_NOTE_DRAFT_INSTRUCTION_MAX),
  /**
   * The inputs' Source connections when the draft was started. Every later check
   * and the saved Note's lineage pins answer to these as well as to the live
   * lineage, so rebinding or clearing an input item's connection
   * (`source.item.update`) never drops the original Source's policy.
   */
  source_connection_ids: z.array(z.string().min(1).max(64)).max(200).optional(),
}).strict();
export type FrozenDraft = z.infer<typeof Frozen>;
export type Identity = {spaceId: string; userId: string};
const personActor = (identity: Identity) => ({space_id: identity.spaceId, principal: {kind: 'user', id: identity.userId}, on_behalf_of_user_id: identity.userId}) as unknown as OperationActor;

/** Every pinned revision still exists and the person alone fully reads its Note inside the bound Project closure. */
export async function inputsReadable(db: Queryable, identity: Identity, projectId: string, inputs: readonly {note_id: string; version: number}[]): Promise<boolean> {
  const ids = [...new Set(inputs.map(input => input.note_id))];
  if ((await noteAgentReadableIds(db, identity.spaceId, ids)).size !== ids.length) return false;
  const actor = personActor(identity);
  for (const input of inputs) {
    if (!await readPluginReference(db, actor, {type: 'space_object', id: input.note_id}, [identity.userId], contentRowDecision, null, projectId)) return false;
    if (!await readNoteRevision(db, {spaceId: identity.spaceId, noteId: input.note_id, version: input.version})) return false;
  }
  return true;
}

/**
 * The Sources the inputs' content came from (their lineage), held until commit, and
 * whether the person still reads every one of them under its own reader consent. A
 * draft is derived from those Sources: withdrawing the person's read of one withdraws
 * the draft, even while the Note's own ACL still lets them read it.
 */
export async function draftSources(db: Queryable, identity: Identity, frozen: FrozenDraft, hold = true) {
  const lineage = await draftSourceIds(db, identity, frozen);
  // An input whose lineage cannot be verified is read as restricted: nothing is readable or sent.
  if (!lineage) return {sourceIds: [] as string[], snapshots: await loadSourcePolicySnapshots(db, identity.spaceId, []), readable: false};
  const sourceIds = lineage;
  // Writes and sends hold the Sources until commit; a read-only answer only reads them.
  if (hold && sourceIds.length) await db.query(`SELECT id FROM source_connections WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE`, [identity.spaceId, sourceIds]);
  const snapshots = await loadSourcePolicySnapshots(db, identity.spaceId, sourceIds);
  const role = await loadViewerSpaceRole(db, identity.spaceId, identity.userId);
  const readable = sourceIds.every(id => { const snapshot = snapshots.get(id); return !!snapshot && sourcePolicyAllowsRead(snapshot, {viewerUserId: identity.userId, agentId: null, viewerSpaceRole: role}); });
  return {sourceIds, snapshots, readable};
}
/** The inputs' whole live Source lineage and the connections pinned when the draft started; `null` when an input's lineage cannot be verified. */
export async function draftSourceIds(db: Queryable, identity: Identity, frozen: Pick<FrozenDraft, 'inputs' | 'source_connection_ids'>): Promise<string[] | null> {
  const lineage = await lineageConnectionsById(db, identity.spaceId, 'space_object', frozen.inputs.map(i => i.note_id));
  if ([...lineage.values()].some(ids => !ids)) return null;
  return [...new Set([...[...lineage.values()].flatMap(ids => ids ?? []), ...(frozen.source_connection_ids ?? [])])].sort();
}
/**
 * Generic Run reads (Run detail, I/O, lists) of a draft Run: only the person who started
 * it — no Space oversight, the same rule reading-method Runs keep — and only while they
 * still read its Project and every pinned input, as the plugin's own preview requires.
 */
export async function draftRunReadable(db: Queryable, run: {space_id: string; project_id?: string | null; instructed_by_user_id?: string | null; contract_snapshot_json?: unknown}, viewerUserId: string): Promise<boolean> {
  const frozen = Frozen.safeParse(objectValue(objectValue(run.contract_snapshot_json).workflow_input_json).plugin_note_draft);
  const owner = optionalString(run.instructed_by_user_id);
  if (!frozen.success || !owner || owner !== viewerUserId || run.project_id !== frozen.data.project_id) return false;
  return draftReadable(db, {spaceId: run.space_id, userId: owner}, frozen.data);
}

/**
 * The person still reads the Project the draft belongs to, every input, and every Source
 * of an input. With the lock callback (sends, publication, saves) every fact this rests on is
 * locked until commit first, in the canonical Delivery order: the Project audience
 * (`lockProjectAudience`, which membership writers conflict with), then each input
 * Note's content-read authority (Space, the Note root, then the person's grant — the
 * order `content.access.update` takes root and grants —, its Project scope and shares —
 * `lockContentReadAuthority`) in id order, then the Sources. A
 * concurrent membership removal, unshare or revoke commits first and is seen, or waits.
 */
export async function authorizeDraft(db: Queryable, identity: Identity, frozen: FrozenDraft, lock?: () => Promise<void>): Promise<void> {
  await lock?.();
  await assertProjectReadable(db, identity.spaceId, frozen.project_id, identity.userId);
  if (!await inputsReadable(db, identity, frozen.project_id, frozen.inputs)) throw new HttpError(403, 'A draft input Note is no longer readable');
  if (!(await draftSources(db, identity, frozen, lock !== undefined)).readable) throw new HttpError(403, 'A draft input Source is no longer readable');
}
/** {@link authorizeDraft} as a boolean, for entries that answer "unavailable" rather than fail. */
export async function draftReadable(db: Queryable, identity: Identity, frozen: FrozenDraft, lock?: () => Promise<void>): Promise<boolean> {
  try { await authorizeDraft(db, identity, frozen, lock); return true; }
  catch (error) { if (error instanceof HttpError && [403, 404, 409].includes(error.statusCode)) return false; throw error; }
}
