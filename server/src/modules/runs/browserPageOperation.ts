import { BROWSER_INTERACTION_ACTION, type BrowserInteraction, BROWSER_PAGE_ACTION, BROWSER_PAGE_READ, type BrowserPageCommand, type OperationActor, type RegisteredSystemActionDefinition } from '@rainver/protocol';
import { lockActivePerson } from '../access/activePerson.js';
import { recordAgentDataRead } from '../contentAccess/agentReads.js';
import { browserBindingDigest } from '../notifications/browserPairing.js';
import { assertProjectReadableLocked } from '../projects/access.js';
import type { Queryable } from '../routeUtils/common.js';
import { assertCurrentActor } from '../systemActions/operations/actor.js';
import { hidden, OperationError, OperationRefusal } from '../systemActions/operations/errors.js';
import type { OperationRegistration } from '../systemActions/operations/types.js';
import { browserPageRunAuthority, type BrowserPageRun } from './browserPageAuthority.js';
import { browserPageBridge } from './browserPageBridge.js';
import { holdsRestrictedOrdinarySource, persistRunContextTaint, readRunContextTaint } from './contextTaint.js';
import { runToolRequest } from './runToolRequest.js';

const RELEASE = Symbol('browser_page_release');
type ReleaseFacts = { shareId: string; launchId: string; projectId: string | null };

async function admit(db: Queryable, actor: OperationActor, actionId: BrowserPageRun['actionId'] = BROWSER_PAGE_ACTION) {
  const launchId = runToolRequest()?.launchId;
  if (actor.principal.kind !== 'agent' || actor.origin !== 'manual' || actor.effective_origin !== 'manual' ||
      !actor.run_id || !actor.on_behalf_of_user_id || !launchId) throw hidden();
  const run = { runId: actor.run_id, spaceId: actor.space_id, userId: actor.on_behalf_of_user_id, launchId, actionId };
  const authority = await browserPageRunAuthority(db, run);
  if (!authority) throw hidden();
  return { run, authority };
}

function browserRelease(actionId: BrowserPageRun['actionId']): Pick<OperationRegistration, 'releaseFacts' | 'releaseGate'> {
  return {
    releaseFacts(output) {
      return (output as { [RELEASE]?: ReleaseFacts })[RELEASE];
    },
    async releaseGate(db, { actor, facts, data, input }) {
      const status = (data as { status: string }).status;
      // Control lists and prepare hits or misses are direct observations of this share.
      const match = actionId === BROWSER_INTERACTION_ACTION && ['list_controls', 'prepare', 'prepare_focused'].includes((input as BrowserInteraction).action) &&
        ['controls', 'prepared', 'ambiguous', 'no_match', 'too_many_controls', 'controls_changed', 'page_changed'].includes(status);
      if (status !== 'page' && status !== 'image' && !match) return;
      const withheld = () => new OperationError('operation_result_unavailable', 410);
      const release = facts as ReleaseFacts | undefined;
      const { run_id: runId, space_id: spaceId, on_behalf_of_user_id: userId } = actor;
      if (!release || !runId || !userId) throw withheld();
      // Use the same Project → person → Run order as other scoped reads.
      if (release.projectId) await assertProjectReadableLocked(db, spaceId, release.projectId, userId);
      await lockActivePerson(db, spaceId, userId);
      await db.query('SELECT id FROM runs WHERE id=$1 AND space_id=$2 FOR UPDATE', [runId, spaceId]);
      await assertCurrentActor(db, actor);
      const { run, authority } = await admit(db, actor, actionId);
      const digest = await browserBindingDigest(db, userId, true);
      const share = browserPageBridge.lookup(userId);
      if (run.launchId !== release.launchId || authority.project_id !== release.projectId ||
          !share || share.id !== release.shareId || share.tokenDigest !== digest || runToolRequest()?.signal?.aborted) throw withheld();
      await persistRunContextTaint(db, {
        runId, spaceId, instructingUserId: userId, runVisibility: authority.visibility,
        items: [{ ownerUserId: userId, visibility: 'private' }],
        pluginReads: [{ plugin_id: BROWSER_PAGE_READ, data_class: 'sensitive', owner_user_id: userId,
          ...(match ? { browser_match: { run_id: runId, launch_id: run.launchId, share_id: share.id } } : {}) }],
      });
      await recordAgentDataRead(db, {
        spaceId, ownerUserId: userId, runId, agentId: actor.agent_id, actionId,
        resourceType: 'browser_page', resourceIds: [], dataClass: 'sensitive', grantId: null, launchId: run.launchId,
      });
      if (browserPageBridge.lookup(userId)?.id !== release.shareId || runToolRequest()?.signal?.aborted) throw withheld();
    },
  };
}

type InteractionReads = 'clear' | 'matched' | 'other_source' | 'other_share';

/**
 * The instructing person's own shared-tab reads (inspections, inherited history and this
 * Run's matches on the current share) never block interaction. Data from another source or
 * person, and this Run's matches on a replaced share, do. Without a current share the share
 * comparison waits for execute, which always rechecks it.
 */
function interactionReads(taint: Awaited<ReturnType<typeof readRunContextTaint>>, run: BrowserPageRun, shareId: string | undefined): InteractionReads {
  let state: InteractionReads = 'clear';
  for (const read of taint?.plugin_reads ?? []) {
    if (read.data_class !== 'sensitive') continue;
    if (read.plugin_id !== BROWSER_PAGE_READ || read.owner_user_id !== run.userId) return 'other_source';
    const match = read.browser_match;
    if (!match) continue;
    if (match.run_id !== run.runId || match.launch_id !== run.launchId || (shareId && match.share_id !== shareId)) state = 'other_share';
    else if (state === 'clear') state = 'matched';
  }
  // A match lifts the outward-write gate for this share only, so it must not carry other people's content.
  if (state === 'matched' && holdsRestrictedOrdinarySource(taint, run.userId)) return 'other_source';
  return state;
}

const INTERACTION_REFUSALS = {
  other_source: 'This request also holds data from another source, another person or personal memory, so it cannot click or type in the shared tab. Ask in a conversation that has not read that data.',
  other_share: 'The tab was shared again after this request listed or prepared controls on the earlier share. Send a new message in this conversation to continue on the current share; it lists or prepares its controls again.',
} as const;

function assertInteractionReads(state: InteractionReads) {
  if (state === 'other_source' || state === 'other_share') {
    throw new OperationRefusal(409, 'runs', INTERACTION_REFUSALS[state], { code: `browser_interaction_${state}` });
  }
}

export function browserInteractionRegistration(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration {
  return {
    definition: definitions.get(BROWSER_INTERACTION_ACTION)!,
    async resolve(_db, _input, actor) {
      return { authority: `run:${actor.run_id}`, targets: { run_id: actor.run_id }, resourceType: 'run', resourceId: actor.run_id };
    },
    async authorize(db, _input, actor, scope) {
      const { run } = await admit(db, actor, BROWSER_INTERACTION_ACTION);
      const share = browserPageBridge.lookup(run.userId);
      const state = interactionReads(await readRunContextTaint(db, run.spaceId, run.runId), run, share?.id);
      assertInteractionReads(state);
      scope.policyFacts = { browser_match_same_share: state === 'matched' };
    },
    async execute(db, input, actor, invocation) {
      const { run, authority } = await admit(db, actor, BROWSER_INTERACTION_ACTION);
      const share = browserPageBridge.lookup(run.userId);
      if (!share || share.tokenDigest !== await browserBindingDigest(db, run.userId)) return {status: 'waiting_for_browser'};
      // The attachment may have been replaced while the command awaited policy.
      assertInteractionReads(interactionReads(await readRunContextTaint(db, run.spaceId, run.runId), run, share.id));
      const output = await browserPageBridge.execute(share, input as BrowserInteraction, invocation?.signal ?? runToolRequest()?.signal, run);
      return { ...output, [RELEASE]: { shareId: share.id, launchId: run.launchId, projectId: authority.project_id } satisfies ReleaseFacts };
    },
    ...browserRelease(BROWSER_INTERACTION_ACTION),
  };
}

export function browserPageRegistration(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration {
  return {
    definition: definitions.get(BROWSER_PAGE_ACTION)!,
    readKind: 'content',
    async resolve(_db, _input, actor) {
      return { authority: `run:${actor.run_id}`, targets: { run_id: actor.run_id }, resourceType: 'run', resourceId: actor.run_id };
    },
    async authorize(db, _input, actor) {
      await admit(db, actor);
    },
    async execute(db, input, actor, invocation) {
      const { run, authority } = await admit(db, actor);
      const share = browserPageBridge.lookup(run.userId);
      if (!share || share.tokenDigest !== await browserBindingDigest(db, run.userId)) return { status: 'waiting_for_browser' };
      // An image is released only to a Host that saves it as a private file instead of printing its bytes.
      if ((input as BrowserPageCommand).action === 'capture' && !runToolRequest()?.imageFiles) {
        return { status: 'capture_refused', reason: 'host_update_required' };
      }
      const output = await browserPageBridge.execute(share, input as BrowserPageCommand, invocation?.signal ?? runToolRequest()?.signal, run);
      return output.status === 'page' || output.status === 'image'
        ? { ...output, [RELEASE]: { shareId: share.id, launchId: run.launchId, projectId: authority.project_id } satisfies ReleaseFacts }
        : output;
    },
    ...browserRelease(BROWSER_PAGE_ACTION),
  };
}
