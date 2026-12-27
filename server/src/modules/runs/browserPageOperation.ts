import { createHash } from 'node:crypto';
import {
  BROWSER_INTERACTION_ACTION,
  type BrowserInteraction,
  BROWSER_PAGE_ACTION,
  BROWSER_PAGE_READ,
  type BrowserPageCommand,
  type OperationActor,
  type RegisteredSystemActionDefinition,
} from '@rainver/protocol';
import { lockActivePerson } from '../access/activePerson.js';
import { recordAgentDataRead } from '../contentAccess/agentReads.js';

import { assertProjectReadableLocked } from '../projects/access.js';
import type { Queryable } from '../routeUtils/common.js';
import { assertCurrentActor } from '../systemActions/operations/actor.js';
import { hidden, OperationError, OperationRefusal } from '../systemActions/operations/errors.js';
import type { OperationRegistration } from '../systemActions/operations/types.js';
import { browserPageRunAuthority, type BrowserPageRun } from './browserPageAuthority.js';
import { browserGrant, sendBrowser } from './browserHost.js';
import {
  holdsRestrictedOrdinarySource,
  persistRunContextTaint,
  readRunContextTaint,
} from './contextTaint.js';
import { runToolRequest } from './runToolRequest.js';

const RELEASE = Symbol('browser_page_release');
type ReleaseFacts = {
  parent?: string;
  summary: boolean;
  shareId: string;
  revision: number;
  parentRevision?: number;
  binding: string;
  launchId: string;
  projectId: string | null;
};

// Grants are immutable until replaced. Include the selected site's effective
// permissions and all Page identity dimensions, including the parent's grant.
function browserBinding(share: NonNullable<Awaited<ReturnType<typeof browserGrant>>>, summary: boolean) {
  return createHash('sha256').update(JSON.stringify([
    share.host, share.task, share.agent, share.id, share.parentGrant, share.project, summary, share.settings,
  ])).digest('hex');
}

function summaryFor(
  authority: NonNullable<Awaited<ReturnType<typeof browserPageRunAuthority>>>,
  share: Awaited<ReturnType<typeof browserGrant>>,
) {
  // The effective existing-tab grant opts a private Task into page content. A Project
  // grant does so for its owner's own turns, whose replies keep the conversation's audience.
  return authority.summary && !share?.project && !(authority.private_task && share?.settings.existing_tab);
}

async function admit(
  db: Queryable,
  actor: OperationActor,
  actionId: BrowserPageRun['actionId'] = BROWSER_PAGE_ACTION,
) {
  const launchId = runToolRequest()?.launchId;
  if (
    actor.principal.kind !== 'agent' ||
    !(
      (actor.origin === 'manual' && actor.effective_origin === 'manual') ||
      (actor.origin === 'scheduled' && actor.effective_origin === 'automation') ||
      (actor.origin === 'delegated' && actor.effective_origin === 'manual')
    ) ||
    !actor.run_id ||
    !actor.on_behalf_of_user_id ||
    !launchId
  )
    throw hidden();
  const run = {
    runId: actor.run_id,
    spaceId: actor.space_id,
    userId: actor.on_behalf_of_user_id,
    launchId,
    actionId,
  };
  const authority = await browserPageRunAuthority(db, run);
  if (!authority) throw hidden();
  return { run, authority };
}

function browserRelease(
  actionId: BrowserPageRun['actionId'],
): Pick<OperationRegistration, 'releaseFacts' | 'releaseGate'> {
  return {
    releaseFacts(output) {
      return (output as { [RELEASE]?: ReleaseFacts })[RELEASE];
    },
    async releaseGate(db, { actor, facts, data, input }) {
      const status = (data as { status: string }).status;
      // Any released DOM text, control observation or image belongs to this binding.
      const match =
        (actionId === BROWSER_INTERACTION_ACTION &&
          ['list_controls', 'prepare', 'prepare_focused'].includes((input as BrowserInteraction).action) &&
          [
            'controls',
            'prepared',
            'ambiguous',
            'no_match',
            'too_many_controls',
            'controls_changed',
            'page_changed',
          ].includes(status));
      const sensitive = status === 'page' || status === 'image' || match;
      if (!sensitive && status !== 'acted' && status !== 'effect_uncertain' && status !== 'navigated') return;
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
      const share = await browserGrant(db, run, true, (input as BrowserInteraction).site);
      const summary = summaryFor(authority, share);
      if (
        run.launchId !== release.launchId ||
        authority.project_id !== release.projectId ||
        !share ||
        share.parentGrant !== release.parent ||
        share.id !== release.shareId ||
        share.revision !== release.revision ||
        share.parentRevision !== release.parentRevision ||
        browserBinding(share, summary) !== release.binding ||
        summary !== release.summary ||
        runToolRequest()?.signal?.aborted
      )
        throw withheld();
      if (!sensitive) return;
      await persistRunContextTaint(db, {
        runId,
        spaceId,
        instructingUserId: userId,
        runVisibility: authority.visibility,
        items: [{ ownerUserId: userId, visibility: 'private', pluginReadOwner: true }],
        pluginReads: [
          {
            plugin_id: BROWSER_PAGE_READ,
            data_class: 'sensitive',
            owner_user_id: userId,
          },
        ],
      });
      await recordAgentDataRead(db, {
        spaceId,
        ownerUserId: userId,
        runId,
        agentId: actor.agent_id,
        actionId,
        resourceType: 'browser_page',
        resourceIds: [],
        dataClass: 'sensitive',
        grantId: share.id,
        launchId: run.launchId,
      });
      if (
        (await browserGrant(db, run, false, (input as BrowserInteraction).site))?.id !== release.shareId ||
        runToolRequest()?.signal?.aborted
      )
        throw withheld();
    },
  };
}

/**
 * A page belongs to one person: text taken from somebody else's content must not be typed into it. The person's own
 * earlier reads never matter here; the current per-site grant decides what may be clicked or typed.
 */
async function assertNoForeignContent(db: Queryable, run: BrowserPageRun) {
  if (holdsRestrictedOrdinarySource(await readRunContextTaint(db, run.spaceId, run.runId), run.userId))
    throw new OperationRefusal(
      409,
      'runs',
      "This conversation holds another person's private content or memory, so it cannot click or type in this browser. Use a conversation that has not read it.",
      { code: 'browser_interaction_other_source' },
    );
}

export function browserInteractionRegistration(
  definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>,
): OperationRegistration {
  return {
    definition: definitions.get(BROWSER_INTERACTION_ACTION)!,
    async resolve(_db, _input, actor) {
      return {
        authority: `run:${actor.run_id}`,
        targets: { run_id: actor.run_id },
        resourceType: 'run',
        resourceId: actor.run_id,
      };
    },
    async authorize(db, _input, actor) {
      const { run } = await admit(db, actor, BROWSER_INTERACTION_ACTION);
      await assertNoForeignContent(db, run);
    },
    async execute(db, input, actor, invocation) {
      const { run, authority } = await admit(db, actor, BROWSER_INTERACTION_ACTION);
      const share = await browserGrant(db, run, false, (input as BrowserInteraction).site);
      if (!share) return { status: 'waiting_for_browser' };
      const summary = summaryFor(authority, share);
      // Other content may have been added while the command awaited policy.
      await assertNoForeignContent(db, run);
      const output = await sendBrowser(
        run,
        share,
        input as BrowserInteraction,
        summary,
        invocation?.signal ?? runToolRequest()?.signal,
      );
      return {
        ...output,
        [RELEASE]: {
          summary,
          parent: share.parentGrant,
          shareId: share.id,
          revision: share.revision,
          parentRevision: share.parentRevision,
          binding: browserBinding(share, summary),
          launchId: run.launchId,
          projectId: authority.project_id,
        } satisfies ReleaseFacts,
      };
    },
    ...browserRelease(BROWSER_INTERACTION_ACTION),
  };
}

export function browserPageRegistration(
  definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>,
): OperationRegistration {
  return {
    definition: definitions.get(BROWSER_PAGE_ACTION)!,
    readKind: 'content',
    async resolve(_db, _input, actor) {
      return {
        authority: `run:${actor.run_id}`,
        targets: { run_id: actor.run_id },
        resourceType: 'run',
        resourceId: actor.run_id,
      };
    },
    async authorize(db, _input, actor) {
      await admit(db, actor);
    },
    async execute(db, input, actor, invocation) {
      const { run, authority } = await admit(db, actor);
      const share = await browserGrant(db, run, false, (input as BrowserInteraction).site);
      if (!share) return { status: 'waiting_for_browser' };
      const summary = summaryFor(authority, share);
      // An image is released only to a Host that saves it as a private file instead of printing its bytes.
      if ((input as BrowserPageCommand).action === 'capture' && !runToolRequest()?.imageFiles) {
        return { status: 'capture_refused', reason: 'host_update_required' };
      }
      const output = await sendBrowser(
        run,
        share,
        input as BrowserPageCommand,
        summary,
        invocation?.signal ?? runToolRequest()?.signal,
      );
      if (output.status !== 'page' && output.status !== 'image' && output.status !== 'navigated')
        return output;
      const release = {
        summary,
        parent: share.parentGrant,
        shareId: share.id,
        revision: share.revision,
        parentRevision: share.parentRevision,
        binding: browserBinding(share, summary),
        launchId: run.launchId,
        projectId: authority.project_id,
      } satisfies ReleaseFacts;
      if (
        output.status === 'image' &&
        output.capture_id &&
        (!share.settings.unknown_effects || !runToolRequest()?.capturePoint)
      ) {
        // Older Hosts validate the old strict image shape. They still receive the image, with no click handle.
        const { capture_id, ...image } = output;
        return { ...image, [RELEASE]: release };
      }
      return { ...output, [RELEASE]: release };
    },
    ...browserRelease(BROWSER_PAGE_ACTION),
  };
}
