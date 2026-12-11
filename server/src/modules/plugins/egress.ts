import {applicationContactWrites, audienceWithinProject, runScenario} from './dataAccess.js';
import {GMAIL_APPLICATION_FACT_ACTION, isProjectNoteAgentAction} from '@rainver/protocol';
import type {OperationActor, RegisteredSystemActionDefinition} from '@rainver/protocol';
import type {Queryable} from '../routeUtils/common.js';
import {gmailAgentReadConsentLive, gmailApplicationWriteConsents, GMAIL_CONSENT_ID, GMAIL_CONSENT_IDS} from '../sources/gmail/gmailAgentReadGrants.js';
import {hasEgressRestrictedPluginRead, hasSensitivePluginRead, readRunContextTaint} from '../runs/contextTaint.js';

/**
 * Writes a Run may still make after an egress-restricted read (ADR 0030):
 * asking for authorization and Memory (forced into a gated proposal that
 * inherits the sensitivity). All other side-effecting actions, including
 * sensitive plugin proposals, are outward and refused by
 * `sensitivePluginReadBlocksOutward`.
 */
const TAINTED_RUN_WRITES = new Set(['authorization.request', 'memory.remember', 'memory.revise',
  // ADR 0034: the owner's application-update automation, also after this conversation read mail. Drafting
  // is an owner-only card only the owner decides directly; pausing or ending narrows; the flag keeps a
  // message id for the owner. Each executor admits only the owner's turn in their own private
  // conversation, or the automation's own Run; none publishes anything to anyone else.
  'source.gmail.application_updates.propose', 'source.gmail.application_updates.set_status', 'source.gmail.application_updates.flag',
  // ADR 0035: the owner's combined card (only parts the separate cards above already allow) and ending a delegation (narrowing).
  'source.gmail.setup.propose', 'source.gmail.delegation.end']);

export function isOutwardAfterSensitiveRead(definition: Pick<RegisteredSystemActionDefinition, 'id' | 'side_effects'>): boolean {
  return definition.id === 'project.reading.read_public'
    || (definition.side_effects !== 'none' && !TAINTED_RUN_WRITES.has(definition.id));
}

/** An Applications write may be allowed to publish current facts without publishing their history. */
export async function suppressApplicationHistory(
  db: Queryable, pluginId: string, actor: Pick<OperationActor, 'space_id' | 'run_id' | 'principal'>,
): Promise<true | undefined> {
  if (pluginId !== 'phd_application' || actor.principal.kind !== 'agent' || !actor.run_id) return;
  const taint = await readRunContextTaint(db, actor.space_id, actor.run_id);
  return hasSensitivePluginRead(taint) ? true : undefined;
}

/** Policy-context facts for an Agent action; read from the Run's merge-only taint, never from the call. */
export async function sensitiveTaintEgressContext(db: Queryable, spaceId: string, runId: string | null, definition: Pick<RegisteredSystemActionDefinition, 'id' | 'side_effects'>): Promise<{sensitive_plugin_read_taint: boolean; outward_action: boolean}> {
  const outward = isOutwardAfterSensitiveRead(definition);
  if (!runId) return {sensitive_plugin_read_taint: false, outward_action: outward};
  return {sensitive_plugin_read_taint: hasEgressRestrictedPluginRead(await readRunContextTaint(db, spaceId, runId)), outward_action: outward};
}


// These commands store data in the bound Project. Nested tasks and references
// also pass the core port's own Project and access checks.
const APPLICATION_PROJECT_WRITES = new Set([
  'application.create', 'application.update', 'application.update_status', 'application.record_submission', 'application.propose_status',
  'deadline.add', 'deadline.update', 'deadline.remove',
  'funding.link', 'funding.unlink', 'material.add', 'material.update', 'material.remove',
  'material.link_note', 'material.add_source', 'material.remove_source',
  'library.add', 'library.update', 'library.remove',
].map(action => `plugin.phd_application.${action}`));

/**
 * Operation-registered same-Project writes a conversation holding Gmail reads may make; the executor gives each
 * refusal one public blocker. `task.create_batch` shares the decision through its own dispatcher path.
 */
export const GMAIL_DERIVED_PROJECT_WRITES: ReadonlySet<string> = new Set([
  ...APPLICATION_PROJECT_WRITES, ...applicationContactWrites, 'task.create', 'task.update',
]);

/**
 * Why a Gmail-derived Project write was refused. Fixed codes that name no record, mailbox, message or person, so
 * the writer's tool result may carry them:
 * - `conversation_not_eligible`: not the writer's own manual turn in an ordinary conversation of this Project
 *   whose every reader works in it.
 * - `linked_write`: a Task write with links or references, which mail-derived Tasks may not carry.
 * - `gmail_share_required`: a Gmail read here is not covered by a live grant that allows saving Project facts —
 *   the mailbox owner's own live consent for their own turn (renewed for the same mailbox and Project, for
 *   Applications and contact writes only), or the live Project-wide share it was read under. An individual or
 *   owner-only grant, or an ended share, is not one, and a later share does not cover earlier reads: the recovery
 *   is a new conversation that reads again under the share.
 * - `gmail_other_project`: a Gmail read here belongs to another Project.
 * - `restricted_source`: other restricted data (a digest's mail, another person's private content, including the
 *   mailbox owner's own content that is not a covered read), or a read whose source or owner the server cannot
 *   verify; only a new conversation (an isolated read/write context) recovers.
 */
export type GmailDerivedWriteBlocker = 'conversation_not_eligible' | 'linked_write' | 'gmail_share_required' | 'gmail_other_project' | 'restricted_source';
/** `blocker: null`: the context holds no Gmail read (or the action is no Gmail-derivable write); its refusal stays generic. */
export type GmailDerivedWriteDecision = {admitted: true} | {admitted: false; blocker: GmailDerivedWriteBlocker | null};

const refused = (blocker: GmailDerivedWriteBlocker | null): GmailDerivedWriteDecision => ({admitted: false, blocker});

/** These write paths resolve their Project and check the actor's write authority
 * before policy evaluation. Only include operations whose effects stay in that Project. */
export async function canWriteGmailDerivedProjectContent(
  db: Queryable, actor: Pick<OperationActor, "space_id" | "run_id" | "effective_origin" | "on_behalf_of_user_id">, actionId: string, targets: unknown, input: unknown,
  unstartedCancellationProject?: string,
): Promise<boolean> {
  return (await gmailDerivedProjectWriteDecision(db, actor, actionId, targets, input, unstartedCancellationProject)).admitted;
}

/**
 * The one decision for a same-Project write by a Run whose context holds Gmail reads. Only server-recorded
 * provenance counts: each read's Project and grant were verified at its release and are carried with the
 * conversation (`contextTaint.ts`); nothing the Agent says about where a fact came from is consulted.
 */
export async function gmailDerivedProjectWriteDecision(
  db: Queryable, actor: Pick<OperationActor, "space_id" | "run_id" | "effective_origin" | "on_behalf_of_user_id">, actionId: string, targets: unknown, input: unknown,
  unstartedCancellationProject?: string,
): Promise<GmailDerivedWriteDecision> {
  // The owner's application-update automation records external facts only through its dedicated gate (ADR 0034).
  if (actionId === GMAIL_APPLICATION_FACT_ACTION) {
    const {gmailApplicationFactAdmitted} = await import('../sources/gmail/gmailApplicationUpdates.js');
    return await gmailApplicationFactAdmitted(db, {...actor, principal: {kind: 'agent'}} as never, input)
      ? {admitted: true} : refused('conversation_not_eligible');
  }
  const application = APPLICATION_PROJECT_WRITES.has(actionId) || applicationContactWrites.has(actionId);
  const task = actionId === 'task.create' || actionId === 'task.update' || actionId === 'task.create_batch';
  // Only the core Task registration can provide the Project of a locked, eligible Task.
  const supportsSharedGrant = application || task;
  const cancellation = actionId === 'task.set_status' && unstartedCancellationProject !== undefined;
  if ((!application && !task && !cancellation && !isProjectNoteAgentAction(actionId)) || !actor.run_id) return refused(null);
  // Held until commit without upgrading the actor pin's FOR SHARE (`readRunContextTaint`).
  const taint = await readRunContextTaint(db, actor.space_id, actor.run_id, {forShare: true});
  const reads = taint?.plugin_reads?.filter(read => read.data_class === 'sensitive');
  // Any Gmail-derived read, including a digest's or the owner's automation ledger (`core:gmail_digest`), which no
  // grant below covers: the refusal still names its reason.
  if (!reads?.some(read => (GMAIL_CONSENT_IDS as readonly string[]).includes(read.plugin_id))) return refused(null);
  if (actor.effective_origin !== 'manual' || !actor.on_behalf_of_user_id) return refused('conversation_not_eligible');
  const options = input as {reference?: unknown; links?: readonly unknown[]};
  if (!application && (options.reference || options.links?.length)) return refused('linked_write');
  const projectId = cancellation ? unstartedCancellationProject : (targets as {project_id?: unknown} | null)?.project_id;
  if (typeof projectId !== 'string') return refused('conversation_not_eligible');
  if (actionId === 'task.create_batch') {
    const {tasks} = input as {tasks?: Array<{project_id?: string; links?: unknown[]}>};
    if (!Array.isArray(tasks) || !tasks.length ||
      tasks.some(item => !item || item.links?.length || (item.project_id && item.project_id !== projectId))) return refused('linked_write');
  }
  if (taint?.personal_memory_grant_ids.length) return refused('restricted_source');
  // Another person's personal plugin data in this context, or a read whose owner is unknown, is never covered by a
  // mailbox consent or share, on any path below (the writer's own consent, a share, a Project Note, a cancellation).
  if (taint?.plugin_reads?.some(read => read.data_class !== 'sensitive' && read.owner_user_id !== actor.on_behalf_of_user_id)) return refused('restricted_source');
  const grants = new Map<string, string>();
  for (const read of reads) {
    if (read.plugin_id !== GMAIL_CONSENT_ID || !read.owner_user_id || !read.gmail_scope) return refused('restricted_source');
    if (read.gmail_scope.project_id !== projectId) return refused('gmail_other_project');
    if (!supportsSharedGrant && !cancellation && read.owner_user_id !== actor.on_behalf_of_user_id) return refused('gmail_share_required');
    const {grant_id} = read.gmail_scope;
    if (grants.has(grant_id) && grants.get(grant_id) !== read.owner_user_id) return refused('restricted_source');
    grants.set(grant_id, read.owner_user_id);
  }
  if (supportsSharedGrant) {
    const writer = actor.on_behalf_of_user_id;
    const sharedGrants = new Map(grants);
    const ownGrantIds = [...grants].filter(([, owner]) => owner === writer).map(([id]) => id);
    let renewed = false;
    if (application && ownGrantIds.length) {
      for (const consent of await gmailApplicationWriteConsents(db, {
        spaceId: actor.space_id, ownerUserId: writer, projectId, grantIds: ownGrantIds,
      })) {
        sharedGrants.delete(consent.original_id);
        renewed ||= consent.renewed;
      }
    } else {
      for (const grantId of ownGrantIds.sort()) {
        if (await gmailAgentReadConsentLive(db, {spaceId: actor.space_id, ownerUserId: writer, projectId, grantId})) sharedGrants.delete(grantId);
      }
    }
    if (sharedGrants.size) {
      // A named member's read scope or another source cannot authorize saving Project facts. A share covers only
      // its own reads: the mailbox owner's other private content in this context (`ordinary_owner_user_ids`,
      // kept apart from read provenance) is never covered, and an older summary that cannot tell them apart counts as such.
      const sharedOwners = new Set(sharedGrants.values());
      if (taint?.ordinary_owner_user_ids.length ||
        taint?.non_instructing_owner_user_ids.some(owner => !sharedOwners.has(owner))) return refused('restricted_source');
      const {gmailSharedProjectWriteDecision} = await import('../sources/gmail/gmailDelegatedReadOperation.js');
      const shared = await gmailSharedProjectWriteDecision(db, actor, projectId, sharedGrants);
      return shared === 'admitted' ? {admitted: true} : refused(shared);
    }
    if (taint?.non_instructing_owner_user_ids.length) return refused('restricted_source');
    if (!renewed) return {admitted: true};
    const scenario = await runScenario(db, actor);
    return scenario?.origin === 'manual' && scenario.audience.includes(writer)
      && await audienceWithinProject(db, actor.space_id, projectId, scenario.audience) ? {admitted: true} : refused('conversation_not_eligible');
  }
  // A peer's fixed cancellation publishes no Gmail text, but all original consents must still be live.
  const permittedOwners = cancellation ? new Set(grants.values()) : new Set<string>();
  if (taint?.non_instructing_owner_user_ids.some(owner => !permittedOwners.has(owner)) ||
    (cancellation && reads.length !== taint?.plugin_reads?.length)) return refused('restricted_source');
  for (const [grantId, ownerUserId] of [...grants].sort(([a], [b]) => a.localeCompare(b))) {
    if (!await gmailAgentReadConsentLive(db, { spaceId: actor.space_id, ownerUserId, grantId, projectId })) return refused('gmail_share_required');
  }
  return {admitted: true};
}

const REFUSAL_PREFIX = 'This conversation includes restricted data from a current or earlier read, so the Agent cannot save this change. ';
/** Where a person enters the change themselves: Applications and contacts, or the Task on the Project Board. */
const manualEntry = (task: boolean) => task ? 'make the change on the Project Board' : 'enter the verified change in Applications or Contacts';
const newConversation = (task: boolean) => {
  const direct = 'Start a new conversation in this Project and read the mail there under a Project-wide share, or a Project editor can '
    + manualEntry(task) + '.';
  if (task) return direct;
  return "For an application backfill from the instructing mailbox owner's own mail, search with source.gmail.mail.read and prepare_application_backfill in this Project turn. "
    + 'Then call source.gmail.application_updates.propose with backfill_read_mail so the owner can confirm the selection for private verification. '
    + 'Direct edits need a separate path. ' + direct;
};
const BLOCKER_MESSAGES: Record<GmailDerivedWriteBlocker, (task: boolean) => string> = {
  gmail_share_required: task => 'Gmail-derived changes require a live grant for the same Project that allows saving them: '
    + 'the mailbox owner\'s own consent, or the mailbox shared with the whole Project. A share covers only mail read under it; '
    + 'an individual or owner-only read authorization, or a grant that has ended, does not. ' + newConversation(task),
  gmail_other_project: task => 'A Gmail read in this conversation belongs to another Project. ' + newConversation(task),
  restricted_source: task => 'It also holds other restricted data, or a read whose source the server cannot verify. ' + newConversation(task),
  conversation_not_eligible: task => 'Gmail-derived changes are saved only in the person\'s own turn, in a conversation of this Project whose readers all work in it. '
    + 'A Project editor can also ' + manualEntry(task) + '.',
  linked_write: () => 'A Task saved from mail cannot carry links or references; save it without them.',
};

/**
 * The one public refusal of a Gmail-derivable Project write the sensitive-read policy denied after Project write
 * authority passed (`GMAIL_DERIVED_PROJECT_WRITES`), at submission or at the approval of its proposal. It depends
 * only on the Run's context, never on the target.
 */
export function gmailDerivedWriteRefusal(actionId: string, blocker: GmailDerivedWriteBlocker): {module: string; message: string; metadata: {code: string; reason: GmailDerivedWriteBlocker}} {
  const task = actionId.startsWith('task.');
  return {
    module: task ? 'tasks' : 'plugins',
    message: REFUSAL_PREFIX + BLOCKER_MESSAGES[blocker](task),
    metadata: {code: task ? 'task_restricted_context' : 'phd_application_restricted_context', reason: blocker},
  };
}

export function isGmailDerivedWriteBlocker(value: unknown): value is GmailDerivedWriteBlocker {
  return typeof value === 'string' && Object.hasOwn(BLOCKER_MESSAGES, value);
}
