import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { computeNextCheckAt } from "../src/modules/sources/sourceScanCadence.js";
import {AUTHORIZATION_REQUEST_OPERATION_SCHEMAS,FILE_OPERATION_SCHEMAS,READER_QUESTION_OPERATION_SCHEMAS} from '@rainver/protocol';
import {SKILL_LOCAL_OPERATION_SCHEMAS,SKILL_IO_OPERATION_SCHEMAS} from '@rainver/protocol';
import {EVOLUTION_ASSET_OPERATION_SCHEMAS,PROMPT_OPERATION_SCHEMAS,RUNTIME_CONTEXT_REQUEST_OPERATION_SCHEMAS,EVOLUTION_OPERATION_SCHEMAS,RUNTIME_CONTEXT_OPERATION_SCHEMAS,SPACE_OPERATION_SCHEMAS,ACADEMIC_OPERATION_SCHEMAS,READER_OPERATION_SCHEMAS,CONTENT_RETRIEVAL_OPERATION_SCHEMAS} from '@rainver/protocol';
import {waitForLockWaiter} from './support/lockWait.js';
import {resetTables} from './support/resetTables.js';
import {ProjectDefinitionProposalService} from '../src/modules/projects/projectDefinitionProposalService.js';
import {PgProposalApplyService} from '../src/modules/proposals/applyService.js';
import {lockProposalTransitions,withRunTerminalOwner,preparedRunTerminalOwner,prepareOperationRunTerminalOwner} from '../src/modules/systemActions/operations/proposalTransitions.js';
import { record, requestScope } from "../src/modules/systemActions/operations/repository.js";
import { canonical, lockRequestKey, fingerprint } from "../src/modules/systemActions/operations/requestIdentity.js";
import {assertProjectWriterForMutation} from '../src/modules/projects/access.js';
import {assertSourceEgressAllowedForDestination} from '../src/modules/sources/sourcePromptEgress.js';
import type {SourceConnectionRow} from '../src/modules/sources/sourceRepositoryRows.js';
import {reserve,reconcile} from '../src/modules/systemActions/operations/repository.js';
import {contentDecisionFromDb} from '../src/modules/access/contentAccessQuery.js';
import {seedArxivSourceChain} from './support/researchSeeds.js';
import { withPolicyAuditRecovery } from '../src/modules/policy/auditWriter.js';
import { enforce } from '../src/modules/policy/service.js';
import { loadActionRegistry } from '../src/modules/policy/actionRegistry.js';
import { withNoteWrites } from '../src/modules/knowledge/noteWriter.js';
import { dispatchRunOperation } from '../src/modules/runs/operationToolDispatch.js';
import { CliAgentToolTransport } from '../src/modules/runs/cliToolTransport.js';
import { closeDbPool } from '../src/db/pool.js';
import { withTransaction } from '../src/db/tx.js';
import { getDbPool } from "../src/db/pool.js";
import type { RunRecord } from "../src/modules/runs/repository.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { insertKnowledgeItem } from "./support/knowledgeFixtures.js";
import { pruneOperationRequests } from "../src/modules/systemActions/operations/retention.js";
import { insertProposalRow } from '../src/modules/proposals/reviewPackets.js';
import { ProposalApplierRegistry } from '../src/modules/proposals/applierRegistry.js';
import { operationProposalService } from '../src/modules/systemActions/operations/approvals.js';
import { ProjectOperationService } from "../src/modules/projects/projectOperationService.js";
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SYSTEM_ACTION_REGISTRY, NOTE_OBJECT_SCHEMAS, KNOWLEDGE_OBJECT_SCHEMAS, KNOWLEDGE_REVIEW_SCHEMAS,
  RESEARCH_WORKSPACE_SCHEMAS, INQUIRY_OPERATION_SCHEMAS, PROJECT_EXECUTION_SCHEMAS,
  PROJECT_FOLDER_SCHEMAS, PROJECT_FOLDER_IO_SCHEMAS, PROJECT_INGRESS_SCHEMAS,RESEARCH_CONTROL_SCHEMAS,PROJECT_SUMMARY_DRAFT_SCHEMAS,IMPORTED_HISTORY_EXTRACTION_SCHEMAS, PROJECT_MANAGEMENT_SCHEMAS, PROJECT_CORPUS_SCHEMAS, PROJECT_SOURCE_PROPOSAL_SCHEMAS, RESEARCH_EXECUTION_SCHEMAS,
  type SystemActionDefinition,AGENT_OPERATION_SCHEMAS,AGENT_CHAT_OPERATION_SCHEMAS,ROOM_OPERATION_SCHEMAS,PROJECT_AGENT_OPERATION_SCHEMAS,AGENT_GROUP_OPERATION_SCHEMAS,RUN_OPERATION_SCHEMAS,SESSION_OPERATION_SCHEMAS,SESSION_QUERY_SCHEMAS,HOST_COMMAND_OPERATION_SCHEMAS,SETTINGS_COMMAND_OPERATION_SCHEMAS,SETTINGS_DIRECT_OPERATION_SCHEMAS,HOST_DIRECT_OPERATION_SCHEMAS} from '@rainver/protocol';
import { useTestDatabase } from './support/testDatabase.js';
import { seedSpaceOwnerProject, seedSpaceMember, seedRun } from './support/domainSeeds.js';
import { loadRuntimeConfig as loadConfig } from './support/runtimeConfig.js';
import { OperationExecutor } from '../src/modules/systemActions/operations/executor.js';
import { sessionActor, runActor } from '../src/modules/systemActions/operations/actor.js';
import { hidden,OperationBusinessError,policyDenied } from '../src/modules/systemActions/operations/errors.js';
import { formatOperationForAgent } from '../src/modules/systemActions/operations/agentResult.js';
import { HttpError, withQueryableTransaction } from '../src/modules/routeUtils/common.js';
import type { OperationRegistration } from '../src/modules/systemActions/operations/types.js';
import { buildModuleServer } from './support/moduleServer.js';
import { systemActionsModule } from '../src/modules/systemActions/index.js';
import { __setAuthIdentityForTests } from '../src/modules/auth/identity.js';
const ENABLED_USER_OPERATIONS = ["activity.upload","auth.user.disable", "auth.user.enable","context_ops.observations.scan", "context_ops.review_cycle.run", "research.strategy.activate", "research.strategy.evaluate", "research.strategy.materialize", "research.strategy.retry", "board.configure", "board.create", "board.update", "inquiry.thread.create", "job.cancel", "knowledge.note.delete", "knowledge.note.rollback", "note.raise_as_question", "plan.execute", "plan.reconcile", "policy.action_grant.create", "policy.action_grant.revoke", "project.operation.cancel", "project.operation.create", "project.source.backfill", "project.source.bind", "project.source.unbind", "project.source.update", "research.cancel_acquisition", "room.collaboration.get",  "room.collaboration.update_participants", "source.backfill.create_plan", "source.backfill.pause", "source.backfill.preview", "source.backfill.resume", "source.channel.create", "source.channel.scan", "source.channel.set_subscription", "source.channel.update", "source.extraction.dispatch", "source.processing.rule.create", "source.processing.rule.dispatch", "source.processing.rule.update", "source.recipe.create", "source.recommendation.decide", "system.actions.list", "task.create", "task.delete", "task.evaluation.record", "task.move_to_column", "task.place_in_space_board", "task.plan.request", "task.run.create", "task.set_status", "task.update"];
ENABLED_USER_OPERATIONS.push('knowledge.candidate.extract','research.ask_ai',...Object.keys(PROJECT_SOURCE_PROPOSAL_SCHEMAS),...Object.keys(RESEARCH_EXECUTION_SCHEMAS),...Object.keys(NOTE_OBJECT_SCHEMAS),
  ...Object.keys(KNOWLEDGE_OBJECT_SCHEMAS),...Object.keys(KNOWLEDGE_REVIEW_SCHEMAS),
  ...Object.keys(RESEARCH_WORKSPACE_SCHEMAS),...Object.keys(INQUIRY_OPERATION_SCHEMAS),
  ...Object.keys(PROJECT_EXECUTION_SCHEMAS),...Object.keys(PROJECT_FOLDER_SCHEMAS),...Object.keys(PROJECT_FOLDER_IO_SCHEMAS),
  ...Object.keys(PROJECT_INGRESS_SCHEMAS),...Object.keys(PROJECT_MANAGEMENT_SCHEMAS),...Object.keys(PROJECT_CORPUS_SCHEMAS),
  ...Object.keys(RESEARCH_CONTROL_SCHEMAS),...Object.keys(PROJECT_SUMMARY_DRAFT_SCHEMAS),...Object.keys(IMPORTED_HISTORY_EXTRACTION_SCHEMAS));
ENABLED_USER_OPERATIONS.push('workspace.change.abandon','workspace.change.complete','workspace.change.get','workspace.change.list','workspace.branch.align','workspace.retention.update','workspace.integration.retry','workspace.integration.verification.get','workspace.integration.verification.configure');
// Agent/Room block: human-only Agent, chat, Room, Agent group, Run and session commands plus the preflight query.
ENABLED_USER_OPERATIONS.push(...Object.keys(AGENT_OPERATION_SCHEMAS),...Object.keys(AGENT_CHAT_OPERATION_SCHEMAS),...Object.keys(ROOM_OPERATION_SCHEMAS),...Object.keys(PROJECT_AGENT_OPERATION_SCHEMAS),
  ...Object.keys(AGENT_GROUP_OPERATION_SCHEMAS),...Object.keys(RUN_OPERATION_SCHEMAS),...Object.keys(SESSION_OPERATION_SCHEMAS),...Object.keys(SESSION_QUERY_SCHEMAS));
// Host block: Host, Location history and imported-session commands (human-only, never grantable).
ENABLED_USER_OPERATIONS.push(...Object.keys(HOST_COMMAND_OPERATION_SCHEMAS),...Object.keys(HOST_DIRECT_OPERATION_SCHEMAS));
// Drafting a share card is an Agent's alone: a person adds the file itself.
ENABLED_USER_OPERATIONS.push(...Object.keys(FILE_OPERATION_SCHEMAS).filter(id=>id!=='file.share.propose'));
// Settings block: system settings / tool configuration commands (human-only, never grantable).
ENABLED_USER_OPERATIONS.push(...Object.keys(SETTINGS_COMMAND_OPERATION_SCHEMAS),...Object.keys(SETTINGS_DIRECT_OPERATION_SCHEMAS));
// Note/Source block: human-only Source item/evidence and Note link/jot commands (explicit, not registry-derived).
ENABLED_USER_OPERATIONS.push('notes.organizer.change','knowledge.note.jot','knowledge.note.link.create','knowledge.note.link.delete','source.evidence.create','source.evidence.link','source.evidence.update','source.item.queue','source.item.remove','source.item.restore','source.item.save_url','source.item.triage','source.item.update');
// Note/Source block continuation: material processing, post-processing, retrieval/preview, backfill start, recipes,
// Custom Sources and Note trash purge (human-only, never grantable; listed explicitly, not registry-derived).
ENABLED_USER_OPERATIONS.push('knowledge.note.trash.purge','source.backfill.start.propose','source.custom.credential.create','source.custom.draft.create','source.custom.handler.activate','source.custom.handler.generate','source.custom.handler.test.request','source.custom.pipeline_bridge','source.custom.repair.request','source.custom.rollback','source.custom.settings.instance.update','source.custom.settings.space.update','source.material.cancel','source.material.request_storage','source.material.show_markdown','source.material.start','source.processing.decision.queue','source.processing.decision.review','source.processing.run_once','source.query.preview','source.recipe.activate','source.recipe.dry_run.request','source.recipe.plan.request','source.retrieval.brief.request','source.retrieval.reindex','source.retrieval.search.request');
// Note/Source block, Gmail: the owner's own connection disconnect/forget and monitor commands (human-only, never grantable; explicit).
// The owner's opt-in for on-demand Agent reads (ADR 0032) is a human command too; the Agent read itself is not a user operation.
ENABLED_USER_OPERATIONS.push('source.gmail.application_updates.execution_options','source.gmail.application_updates.select_execution','source.gmail.application_updates.project_list','source.gmail.application_updates.project_check_now','source.gmail.application_updates.project_set_status','source.gmail.application_updates.project_set_schedule','source.gmail.application_updates.project_create','source.gmail.application_updates.project_change','project.resource_grant.list','project.resource_grant.save','project.resource_grant.revoke','source.gmail.connection.disconnect','source.gmail.connection.forget','source.gmail.connection.set_agent_read','source.gmail.monitor.mailbox_options','source.gmail.monitor.select_mailbox','source.gmail.monitor.set_status','source.gmail.monitor.delete',
  'source.gmail.delegation.revoke','source.gmail.digest.set_status','source.gmail.digest.set_time','source.gmail.digest.end','source.gmail.summary.preview','source.gmail.summary.share');
// Note/Source block, Goals family: goal setup, controls, preview request and theme analysis (human-only, never grantable; explicit).
// The person's own monitoring panel in a conversation others read: their own status, to their browser only.
ENABLED_USER_OPERATIONS.push('monitoring.status.mine','schedule.request.options','schedule.request.choose','work.center.control');
// Information Center commands available to the person managing their topics.
ENABLED_USER_OPERATIONS.push(
  'information.supply.create', 'information.supply.revoke',
  'information.topic_relation.create', 'information.topic_relation.revoke',
  'information.library.keep', 'information.library.remove', 'information.library.block', 'information.library.unblock', 'information.library.backfill',
  'information.recommendation.feedback', 'information.recommendation.shown', 'information.recommendation.preference.set', 'information.recommendation.reset',
  'information.alert.rule.create', 'information.alert.rule.update', 'information.alert.rule.cancel', 'information.alert.settings.set',
);
ENABLED_USER_OPERATIONS.push('source.goal.binding.confirm_source','source.goal.binding.rollback','source.goal.check','source.goal.create','source.goal.delete','source.goal.edit','source.goal.explore','source.goal.feedback','source.goal.follow','source.goal.pause','source.goal.preview.request','source.goal.repair.publish','source.goal.resume','source.goal.save','source.goal.setup.begin','source.goal.setup.message','source.goal.source_preference.set','source.goal.source_preference.undo','source.goal.theme.cancel','source.goal.theme.configure','source.goal.theme.retry');
// Knowledge/Relations/Memory block: Relations, Knowledge item/Claim/relation and object-kind proposals, Knowledge
// retrieval feedback/reindex and a person's own Memory commands (human-only, never grantable; explicit).
ENABLED_USER_OPERATIONS.push(...Object.keys(ACADEMIC_OPERATION_SCHEMAS),...Object.keys(CONTENT_RETRIEVAL_OPERATION_SCHEMAS));
ENABLED_USER_OPERATIONS.push('knowledge.claim.propose_archive','knowledge.claim.propose_create','knowledge.claim.propose_update','knowledge.item.propose_archive','knowledge.item.propose_create','knowledge.item.propose_update','knowledge.object_kind.propose_archive','knowledge.object_kind.propose_create','knowledge.object_kind.propose_deprecate','knowledge.object_kind.propose_update','knowledge.object_schema.propose_import','knowledge.relation.propose_archive','knowledge.relation.propose_create','knowledge.retrieval.feedback','knowledge.retrieval.reindex','memory.archive','memory.proposal.revise','memory.propose_create','memory.propose_update','memory.restore','memory.retrieval.feedback','memory.retrieval.reindex','memory.revert','relation.affiliation.end.propose','relation.affiliation.propose','relation.identity.create','relation.identity.delete','relation.note.create','relation.organization.create','relation.person.archive','relation.person.create','relation.person.update','relation.source_link.create');
// Reader block: the twelve retained Reader write URLs as thirteen human-only commands (two proposal kinds).
ENABLED_USER_OPERATIONS.push(...Object.keys(READER_OPERATION_SCHEMAS),...Object.keys(READER_QUESTION_OPERATION_SCHEMAS));
// Space block: Space creation, membership, settings and content-access commands (human-only, never grantable).
ENABLED_USER_OPERATIONS.push(...Object.keys(SPACE_OPERATION_SCHEMAS));
// Evolution/Prompts/Runtime block: Evolution target/signal and Runtime Context commands (human-only, never grantable).
ENABLED_USER_OPERATIONS.push(...Object.keys(EVOLUTION_OPERATION_SCHEMAS),...Object.keys(RUNTIME_CONTEXT_OPERATION_SCHEMAS));
// The rest of that block: asset/prompt/Reading Method writers, evaluation, proposal-producing, Run/preview requests and read-only queries.
ENABLED_USER_OPERATIONS.push(...Object.keys(EVOLUTION_ASSET_OPERATION_SCHEMAS),...Object.keys(PROMPT_OPERATION_SCHEMAS),...Object.keys(RUNTIME_CONTEXT_REQUEST_OPERATION_SCHEMAS));
ENABLED_USER_OPERATIONS.push(...Object.keys(AUTHORIZATION_REQUEST_OPERATION_SCHEMAS));
ENABLED_USER_OPERATIONS.push(...Object.keys(SKILL_LOCAL_OPERATION_SCHEMAS),...Object.keys(SKILL_IO_OPERATION_SCHEMAS));
// Project work documents: the person's own settings, structure, organisation and entry decisions (human-only, never grantable;
// explicit). The Agent's capture and read tools are not user operations.
ENABLED_USER_OPERATIONS.push('project.work_docs.settings.update','project.work_docs.structure.ensure','project.work_docs.consolidate',
  'project.work_docs.backfill.request','project.work_docs.backfill.cancel','project.work_docs.backfill.resume','project.work_docs.entry.share','project.work_docs.entry.resolve','project.work_docs.document.deprecate',
  'project.work_docs.document.release','project.work_docs.confidential.lift');
ENABLED_USER_OPERATIONS.push('publication.create','publication.import','publication.revoke');
// P5 retained-route migrations: explicit catalog expectations, independent of the live registry.
ENABLED_USER_OPERATIONS.push(
  'activity.archive','activity.consolidate','activity.create',
  'activity.review','activity.summary.request','automation.autonomy.configure',
  'automation.create','automation.fire','automation.update',
  'briefing.personal.adoption.confirm','briefing.personal.adoption.preview','briefing.personal.cancel',
  'briefing.personal.follow_up','briefing.personal.request','briefing.personal.settings.set',
  'briefing.project.adoption.confirm','briefing.project.adoption.preview','briefing.project.cancel',
  'briefing.project.follow_up','briefing.project.request','briefing.project.settings.set',
  'capture.create','capture.file','capture.relocate',
  'daily_capture.run','daily_capture.settings.patch','daily_capture.settings.set',
  'digest.personal.backfill','digest.project.backfill','digest.serendipity.feedback',
  'evolution.bundle.approve','evolution.bundle.decide','evolution.bundle.reject',
  'evolution.bundle.rollback','focus_area.create','focus_area.object.set',
  'focus_area.update','graph.view_state.save','interest.candidate.accept',
  'interest.candidate.dismiss','interest.history.backfill','interest.settings.update',
  'interest.starter_pack.apply','interest.topic.archive','interest.topic.create',
  'interest.topic.update','learning.item.create','learning.item.review',
  'learning.objective.create','proposal.accept','proposal.egress.approve',
  'proposal.reject','proposal.rollback','reading.annotation.retry',
  'reading.composition.retry','reading.deep_read.cancel','reading.deep_read.start',
  'reading.favorite.set','reading.personal_state.set','reading.preference.set',
  'reading.project_state.set','space.egress_notifications.update',
);
ENABLED_USER_OPERATIONS.push(
 'personal.retrieval.search','personal.retrieval.resolve','personal.retrieval.summary.store',
 'personal.retrieval.egress.disclose','personal.retrieval.fused.store',
 'personal_memory_grant.preview','personal_memory_grant.create','personal_memory_grant.revoke',
 // ADR 0030 data-owner consent and content-free Agent read attribution (explicit, not derived from the registry).
 'plugin_data_grant.create','plugin_data_grant.revoke','plugin_data_grant.revoke_run','plugin_data_grant.list','agent_data_read.list',
 // Project-level plugin bindings: Project reader list, Project owner-level bind/unbind (explicit, not derived from the registry).
 'official_plugin.project_binding.list','official_plugin.project_binding.bind','official_plugin.project_binding.unbind',
 'attention.views.record','attention.read_state.change',
);
ENABLED_USER_OPERATIONS.push('calendar.event.create', 'calendar.event.delete', 'calendar.event.update');
ENABLED_USER_OPERATIONS.sort();
const db = useTestDatabase(import.meta.filename);
let space: string, owner: string, project: string, operation: string;
beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool,['spaces','users','source_connectors','source_providers'],{cascade:true});
  space = randomUUID();
  owner = randomUUID();
  project = randomUUID();
  await seedSpaceOwnerProject(db.pool, {
    space,
    owner,
    project
  });
  operation = String((await new ProjectOperationService(db.pool).create({
    spaceId: space,
    userId: owner
  }, project, {
    kind: "custom",
    title: "Research"
  })).id);
});
afterEach(() => __setAuthIdentityForTests(null));
function registration(execute: OperationRegistration['execute'], kind: 'command' | 'query' = 'command'): OperationRegistration {
  const base = SYSTEM_ACTION_REGISTRY.find(d => d.id === 'project.operation.create')!;
  const definition: SystemActionDefinition = {
    ...base,
    execution: {
      kind,
      tx: 'core_owned'
    },
    side_effects: kind === 'query' ? 'none' : 'durable',
    idempotency_required: kind === 'command',
    input_schema: z.object({
      name: z.string()
    }).strict(),
    output_schema: z.object({
      name: z.string(),
      version: z.number()
    }).strict()
  };
  return {
    definition,
    readKind: kind === 'query' ? 'metadata' : undefined,
    async resolve() {
      return {
        authority: `project:${project}`,
        targets: {
          project_id: project
        },
        resourceType: 'project',
        resourceId: project
      };
    },
    async authorize(tx, _input, actor) {
      const r = await tx.query('SELECT id FROM projects WHERE id=$1 AND space_id=$2 AND owner_user_id=$3', [project, actor.space_id, actor.on_behalf_of_user_id]);
      if (!r.rows[0]) throw new Error('not authorized');
    },
    execute
  };
}
function core(r: OperationRegistration) {
  return new OperationExecutor(db.pool, loadConfig({
    SERVER_DATABASE_URL: db.connectionUri
  }), [r]);
}
const actor = () => sessionActor({
  spaceId: space,
  userId: owner
});
const update: OperationRegistration['execute'] = async (tx, input) => {
  return withQueryableTransaction(tx, async joined => {
    const row = (await joined.query<{
      name: string;
      version: number;
    }>('UPDATE project_operations SET title=$2,version=version+1 WHERE id=$1 RETURNING title AS name,version', [operation, (input as {
      name: string;
    }).name])).rows[0];
    return row;
  });
};
describe('transactional operation execution', () => {
  it('supplies immutable host invocation identity and never reexecutes it on replay', async () => {
    const seen:unknown[]=[],key=randomUUID();
    const r=registration(async(tx,input,a,invocation)=>{
      expect(Object.isFrozen(invocation)).toBe(true);
      expect(invocation).toEqual({requestId:'host-request',idempotencyKey:key});
      seen.push(invocation);return update(tx,input,a);
    }),engine=core(r);
    const first=await engine.execute(r.definition.id,{name:'host-bound'},actor(),'host-request',key);
    expect(first.http_status).toBe(200);
    const replay=await engine.execute(r.definition.id,{name:'host-bound'},actor(),'later-request',key);
    expect(replay.body).toEqual(first.body);expect(seen).toHaveLength(1);
  });
  it('commits once and replays after the business version advances; changed input conflicts', async () => {
    const r = registration(update),
      engine = core(r),
      key = randomUUID();
    const beforeVersion = (await db.pool.query('SELECT version FROM project_operations WHERE id=$1', [operation])).rows[0].version;
    const first = await engine.execute(r.definition.id, {
      name: 'new'
    }, actor(), 'first', key);
    expect(first.http_status).toBe(200);
    const replay = await engine.execute(r.definition.id, {
      name: 'new'
    }, actor(), 'replay', key);
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual(first.body);
    expect((await db.pool.query('SELECT version FROM project_operations WHERE id=$1', [operation])).rows[0].version).toBe(beforeVersion + 1);
    expect((await engine.execute(r.definition.id, {
      name: 'changed'
    }, actor(), 'other', key)).http_status).toBe(422);
  });
  it('rolls back invalid output, nested writes and key reservation together', async () => {
    const r = registration(async (tx, input, a) => {
      await update(tx, input, a);
      return {
        invalid: true
      };
    });
    expect((await core(r).execute(r.definition.id, {
      name: 'bad'
    }, actor(), 'bad', randomUUID())).http_status).toBe(500);
    expect((await db.pool.query('SELECT title AS name FROM project_operations WHERE id=$1', [operation])).rows[0].name).toBe('Research');
    expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1', [space])).rows).toHaveLength(0);
  });
  it('rolls back a classified business failure savepoint and replays its sanitized failure', async () => {
    const r = registration(async (tx, input, a) => {
        await update(tx, input, a);
        throw new OperationBusinessError('operation_conflict', 409, 'projects');
      }),
      engine = core(r),
      key = randomUUID();
    expect((await engine.execute(r.definition.id, {
      name: 'bad'
    }, actor(), 'one', key)).http_status).toBe(409);
    const second = await engine.execute(r.definition.id, {
      name: 'bad'
    }, actor(), 'two', key);
    expect(second.replayed).toBe(true);
    expect(second.body).toMatchObject({
      error: {
        request_id: 'two'
      }
    });
    expect((await db.pool.query('SELECT title AS name FROM project_operations WHERE id=$1', [operation])).rows[0].name).toBe('Research');
  });
  it('rejects concurrent duplicates with retryable 409 rather than waiting for the first commit', async () => {
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => entered = resolve),
      wait = new Promise<void>(resolve => release = resolve);
    const r = registration(async (tx, input, a) => {
        entered();
        await wait;
        return update(tx, input, a);
      }),
      engine = core(r),
      key = randomUUID();
    const first = engine.execute(r.definition.id, {
      name: 'once'
    }, actor(), 'one', key);
    await ready;
    try {
      expect((await engine.execute(r.definition.id, {
        name: 'once'
      }, actor(), 'two', key)).body).toMatchObject({
        error: {
          code: 'idempotency_in_progress',
          retryable: true
        }
      });
    } finally {
      release();
      await first;
    }
  });
  it('uses a PG read-only query transaction and withholds query data when required access audit fails', async () => {
    const r = registration(update, 'query');
    expect((await core(r).execute(r.definition.id, {
      name: 'bad'
    }, actor(), 'query')).http_status).toBe(500);
    const reading = registration(async () => ({
      name: 'content',
      version: 1
    }), 'query');
    reading.readAudit = async () => {
      throw new Error('audit down');
    };
    expect((await core(reading).execute(reading.definition.id, {
      name: 'x'
    }, actor(), 'audit')).body).toMatchObject({
      error: {
        code: 'operation_audit_unavailable'
      }
    });
    expect((await db.pool.query('SELECT title AS name FROM project_operations WHERE id=$1', [operation])).rows[0].name).toBe('Research');
  });
  it('rechecks membership on replay and never discloses cached data after revocation', async () => {
    const r = registration(update),
      engine = core(r),
      key = randomUUID();
    await engine.execute(r.definition.id, {
      name: 'private'
    }, actor(), 'one', key);
    await db.pool.query("UPDATE space_memberships SET status='revoked' WHERE space_id=$1 AND user_id=$2", [space, owner]);
    expect((await engine.execute(r.definition.id, {
      name: 'private'
    }, actor(), 'two', key)).body).toMatchObject({
      error: {
        code: 'operation_not_found'
      }
    });
  });
  it('rejects independent transaction control and cannot use an expired scoped port', async () => {
    let held: Parameters<OperationRegistration['execute']>[0] | undefined;
    const r = registration(async tx => {
      held = tx;
      await expect(tx.query('COMMIT')).rejects.toThrow('control refused');
      return {
        name: 'safe',
        version: 1
      };
    });
    expect((await core(r).execute(r.definition.id, {
      name: 'ok'
    }, actor(), 'x', randomUUID())).http_status).toBe(200);
    await expect(held!.query('SELECT 1')).rejects.toThrow('expired');
  });
  it('serves the real catalog through the generic authenticated query while legacy commands stay hidden', async () => {
    __setAuthIdentityForTests({
      spaceId: space,
      userId: owner
    });
    const app = buildModuleServer(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri
    }), [systemActionsModule]);
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/queries/system.actions.list'
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toContain('private');
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.json().status).toBe('succeeded');
      expect(res.json().data.actions.map((a:{id:string})=>a.id).sort()).toEqual(ENABLED_USER_OPERATIONS);
      expect(res.json().data.actions).toEqual(expect.arrayContaining([{id:'system.actions.list',kind:'query',version:1,title:expect.any(String)},{id:'source.backfill.preview',kind:'query',version:1,title:expect.any(String)}]));
      expect((await app.inject({
        method: 'POST',
        url: '/api/v1/actions/research.start_acquisition',
        payload: {
          operation_id: randomUUID()
        }
      })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
function approvalFixture(options:{dependency?:string;type?:string;channel?:string;agentId?:string;runId?:string}={}) {
  const r = registration(update);
  const base = SYSTEM_ACTION_REGISTRY.find(d => d.id === 'project.propose_definition')!;
  r.definition = {
    ...r.definition,
    id: base.id,
    policy_action: base.policy_action,
    gate_class: base.gate_class,
    proposal_type: options.type??base.proposal_type
  };
  r.approval = {
    mode: 'proposal_submission',
    proposalType: options.type??'project_brief_publish',
    gate: {
      kind: 'hard_gate',
      gate_class: 'direction'
    },
    atomicStatusWritersVerified: true,
    async preconditions(tx) {
      return (await tx.query('SELECT version FROM project_operations WHERE id=$1', [operation])).rows[0];
    },
    async create(tx, input, a) {
      const row = await insertProposalRow(tx, {
        spaceId: space,
        projectId: project,
        proposalType: options.type??'project_brief_publish',
        title: 'Fixture approval',
        payload: {
          proposal_type: options.type??'project_brief_publish',
          ...(options.dependency?{depends_on_proposal_id:options.dependency}:{}),
          ...(options.channel?{source_channel_id:options.channel}:{}),
          action_id: 'project.propose_definition',
          project_id: project,
          goal: 'Fixture operation approval',
          name: (input as {
            name: string;
          }).name
        },
        rationale: 'Operation integration fixture',
        createdByUserId: options.agentId?null:a.on_behalf_of_user_id,
        createdByAgentId:options.agentId??null,createdByRunId:options.runId??null,
        ownerUserId: owner,
        requiredApproverRole: 'owner',
        visibility: 'private',
        riskLevel: 'low'
      });
      return row.id;
    }
  };
  const engine = core(r),
    registry = new ProposalApplierRegistry();
  registry.register(options.type??'project_brief_publish', async ({
    db: tx,
    proposal
  }) => ({
    result_type: 'project_brief_version',
    result: (await update(tx, {
      name: proposal.payload_json?.name
    }, actor())) as Record<string, unknown>
  }));
  const service = operationProposalService(loadConfig({
    SERVER_DATABASE_URL: db.connectionUri
  }), registry, engine.registrations);
  return {
    r,
    engine,
    service
  };
}
describe('core-owned Run terminal lifecycle',()=>{
 const world=async()=>{
  const run=randomUUID();await seedRun(db.pool,{id:run,space,owner,agent:randomUUID(),version:randomUUID()});
  const approval=approvalFixture({runId:run});
  const pending=await approval.engine.execute(approval.r.definition.id,{name:'Frozen terminal'},actor(),randomUUID(),randomUUID());
  expect(pending.http_status).toBe(202);const proposal=(pending.body as {proposal_id:string}).proposal_id;
  return {run,proposal,discover:async()=>[{space_id:space,id:run}]};
 };
 it('joins nested canonical Run owners, finishes linked requests atomically and expires the owner after commit',async()=>{
  const {run,proposal,discover}=await world();let captured:ReturnType<typeof preparedRunTerminalOwner>,discoveries=0;
  const r=registration(async(tx,input,a)=>withRunTerminalOwner(tx,discover,async joined=>{
   captured=preparedRunTerminalOwner(joined,space,run);expect(captured).not.toBeNull();
   await joined.query("UPDATE proposals SET status='rejected' WHERE id=$1",[proposal]);return update(joined,input,a);
  }));r.runTerminalOwner={async discover(){discoveries++;return discover();}};
  const engine=core(r),key=randomUUID(),first=await engine.execute(r.definition.id,{name:'Terminalized'},actor(),randomUUID(),key);
  expect(first.http_status,JSON.stringify(first.body)).toBe(200);expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[proposal])).rows).toEqual([{state:'rejected'}]);
  expect(()=>captured!.assertRun(space,run)).toThrow();const before=discoveries;
  expect((await engine.execute(r.definition.id,{name:'Terminalized'},actor(),randomUUID(),key)).body).toEqual(first.body);expect(discoveries).toBe(before);
 });
 it.each(['invalid_output','linked_request_store'])('rolls terminal/domain/core effects back and recovers one audit on %s failure',async failure=>{
  const {proposal,discover}=await world();const before=(await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title;
  const r=registration(async(tx,input,a)=>{await tx.query("UPDATE proposals SET status='rejected' WHERE id=$1",[proposal]);const output=await update(tx,input,a);return failure==='invalid_output'?{name:'bad',version:'PRIVATE invalid'}:output;});r.runTerminalOwner={discover};
  if(failure==='linked_request_store'){await db.pool.query("CREATE FUNCTION refuse_terminal_finish() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='rejected' THEN RAISE EXCEPTION 'PRIVATE transition'; END IF; RETURN NEW; END $$");await db.pool.query('CREATE TRIGGER refuse_terminal_finish BEFORE UPDATE ON operation_idempotency FOR EACH ROW EXECUTE FUNCTION refuse_terminal_finish()');}
  try{const request=randomUUID(),result=await core(r).execute(r.definition.id,{name:'Rollback terminal'},actor(),request,randomUUID());expect(result.http_status,JSON.stringify(result.body)).toBe(500);expect(JSON.stringify(result.body)).not.toContain('PRIVATE');expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[proposal])).rows).toEqual([{status:'pending'}]);expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[proposal])).rows).toEqual([{state:'pending_approval'}]);expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe(before);expect((await db.pool.query("SELECT metadata_json->>'operation_outcome' AS outcome FROM policy_decision_records WHERE metadata_json->>'operation_request_id'=$1",[request])).rows).toEqual([{outcome:'failed'}]);}
  finally{if(failure==='linked_request_store'){await db.pool.query('DROP TRIGGER refuse_terminal_finish ON operation_idempotency');await db.pool.query('DROP FUNCTION refuse_terminal_finish()');}}
 });
 it('rejects preparation by a child port that has no actual host client',async()=>{
  const r=registration(async tx=>{await prepareOperationRunTerminalOwner(tx,tx,space,async()=>[]);return {name:'unreachable',version:1};});
  const result=await core(r).execute(r.definition.id,{name:'Do not write'},actor(),randomUUID(),randomUUID());expect(result.http_status,JSON.stringify(result.body)).toBe(503);expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1',[space])).rows).toEqual([]);
 });
 it('refuses a Run set that grows while waiting for the Project fence',async()=>{
  const first=randomUUID(),later=randomUUID();for(const id of [first,later])await seedRun(db.pool,{id,space,owner,agent:randomUUID(),version:randomUUID()});await db.pool.query('UPDATE runs SET project_id=$2 WHERE id=$1',[first,project]);
  const discover=async(tx:Parameters<OperationRegistration['execute']>[0])=>(await tx.query<{id:string;space_id:string}>('SELECT id,space_id FROM runs WHERE project_id=$1 AND space_id=$2 ORDER BY id',[project,space])).rows;
  const r=registration(async(tx,input,a)=>withRunTerminalOwner(tx,discover,joined=>update(joined,input,a)));r.runTerminalOwner={discover};r.authorize=async tx=>{await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project]);};
  const holder=await db.pool.connect();try{await holder.query('BEGIN');await holder.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE',[project]);const pending=core(r).execute(r.definition.id,{name:'No late closure'},actor(),randomUUID(),randomUUID());await waitForLockWaiter(db.pool);await holder.query('UPDATE runs SET project_id=$2 WHERE id=$1',[later,project]);await holder.query('COMMIT');const result=await pending;expect(result.http_status,JSON.stringify(result.body)).toBe(409);expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');}
  finally{await holder.query('ROLLBACK');holder.release();}
 });
});
describe('canonical Proposal integration', () => {
  it('creates one durable pending Proposal and accepts business/result/decision in one transaction', async () => {
    const {
        r,
        engine,
        service
      } = approvalFixture(),
      key = randomUUID();
    const pending = await engine.execute(r.definition.id, {
      name: 'approved'
    }, actor(), 'pending', key);
    expect(pending.http_status).toBe(202);
    expect((await engine.execute(r.definition.id, {
      name: 'approved'
    }, actor(), 'again', key)).body).toEqual(pending.body);
    const id = (pending.body as {
      proposal_id: string;
    }).proposal_id;
    await service.accept(id, {
      spaceId: space,
      userId: owner
    });
    const replay = await engine.execute(r.definition.id, {
      name: 'approved'
    }, actor(), 'final', key);
    expect(replay.body).toMatchObject({
      status: 'succeeded',
      data: {
        name: 'approved'
      }
    });
    expect(replay.replayed).toBe(true);
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0].state).toBe('succeeded');
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1', [id])).rows[0].status).toBe('accepted');
  });
  it('supersedes drifted approval preconditions without applying the mutation', async () => {
    const {
        r,
        engine,
        service
      } = approvalFixture(),
      key = randomUUID();
    const pending = await engine.execute(r.definition.id, {
        name: 'never'
      }, actor(), 'pending', key),
      id = (pending.body as {
        proposal_id: string;
      }).proposal_id;
    await db.pool.query('UPDATE project_operations SET version=version+1 WHERE id=$1', [operation]);
    // A decided outcome, not a missing Proposal: committed as superseded with the request's refusal.
    expect(await service.accept(id, {
      spaceId: space,
      userId: owner
    })).toMatchObject({proposal: {id, status: 'superseded'}, result_type: 'operation_failure', result: {error: {code: 'operation_approval_superseded'}}});
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1', [id])).rows[0].status).toBe('superseded');
    expect((await engine.execute(r.definition.id, {
      name: 'never'
    }, actor(), 'retry', key)).body).toMatchObject({
      error: {
        code: 'operation_approval_superseded'
      }
    });
  });
  it('reconciles external supersession and refuses accepted-without-atomic-result instead of reexecuting', async () => {
    const {
        r,
        engine
      } = approvalFixture(),
      key = randomUUID();
    const pending = await engine.execute(r.definition.id, {
        name: 'never'
      }, actor(), 'pending', key),
      id = (pending.body as {
        proposal_id: string;
      }).proposal_id;
    await db.pool.query("UPDATE proposals SET status='accepted' WHERE id=$1", [id]);
    expect((await engine.execute(r.definition.id, {
      name: 'never'
    }, actor(), 'retry', key)).body).toMatchObject({
      error: {
        code: 'operation_approval_state_inconsistent'
      }
    });
    await db.pool.query("UPDATE proposals SET status='superseded' WHERE id=$1", [id]);
    expect((await engine.execute(r.definition.id, {
      name: 'never'
    }, actor(), 'retry2', key)).body).toMatchObject({
      error: {
        code: 'operation_approval_superseded'
      }
    });
  });
  it('rejects through the canonical service and never executes the pending command', async () => {
    const {
        r,
        engine,
        service
      } = approvalFixture(),
      key = randomUUID();
    const pending = await engine.execute(r.definition.id, {
        name: 'never'
      }, actor(), 'pending', key),
      id = (pending.body as {
        proposal_id: string;
      }).proposal_id;
    await service.reject(id, {
      spaceId: space,
      userId: owner
    });
    expect((await engine.execute(r.definition.id, {
      name: 'never'
    }, actor(), 'retry', key)).body).toMatchObject({
      error: {
        code: 'operation_approval_rejected'
      }
    });
  });
});
describe('request retention and mandatory audit', () => {
  it('purges only old terminal records, preserves actionable pending, and reconciles expiry without executing', async () => {
    const r = registration(update),
      engine = core(r),
      key = randomUUID();
    await engine.execute(r.definition.id, {
      name: 'once'
    }, actor(), 'terminal', key);
    await db.pool.query("UPDATE operation_idempotency SET terminal_at=now()-interval '8 days' WHERE space_id=$1", [space]);
    const fixture = approvalFixture();
    const pending = await fixture.engine.execute(fixture.r.definition.id, {
      name: 'pending'
    }, actor(), 'pending', randomUUID());
    expect((await pruneOperationRequests(db.pool)).deleted).toBe(1);
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE space_id=$1', [space])).rows[0].state).toBe('pending_approval');
    await db.pool.query("UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1", [(pending.body as {
      proposal_id: string;
    }).proposal_id]);
    await pruneOperationRequests(db.pool);
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE space_id=$1', [space])).rows[0].state).toBe('expired');
  });
  it('withholds command writes and success on policy audit persistence failure', async () => {
    await db.pool.query(`CREATE FUNCTION reject_operation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected audit refusal'; END $$`);
    await db.pool.query('CREATE TRIGGER reject_operation_audit BEFORE INSERT ON policy_decision_records FOR EACH ROW EXECUTE FUNCTION reject_operation_audit()');
    try {
      const r = registration(update);
      expect((await core(r).execute(r.definition.id, {
        name: 'never'
      }, actor(), 'audit', randomUUID())).body).toMatchObject({
        error: {
          code: 'operation_audit_unavailable'
        }
      });
      expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1', [operation])).rows[0].title).toBe('Research');
      expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1', [space])).rows).toHaveLength(0);
    } finally {
      await db.pool.query('DROP TRIGGER reject_operation_audit ON policy_decision_records');
      await db.pool.query('DROP FUNCTION reject_operation_audit()');
    }
  });
});
describe('controlled content-access audit port', () => {
  it('records cross-person B11 reads before content release while same-owner reads add no log', async () => {
    const other = randomUUID(),
      resource = randomUUID();
    await seedSpaceMember(db.pool, {
      space,
      user: other
    });
    await insertKnowledgeItem(db.pool, {
      id: resource,
      spaceId: space,
      title: 'Shared content',
      content: 'body',
      ownerUserId: other,
      createdByUserId: other,
      projectId: project
    });
    const r = registration(async () => ({
      name: 'body',
      version: 1
    }), 'query');
    r.readAudit = async port => {
      await port.recordReads('space_object', [resource]);
    };
    expect((await core(r).execute(r.definition.id, {
      name: 'read'
    }, actor(), 'read')).http_status).toBe(200);
    const logs = (await db.pool.query('SELECT owner_user_id,viewer_user_id FROM content_access_logs WHERE resource_id=$1', [resource])).rows;
    expect(logs).toEqual([{
      owner_user_id: other,
      viewer_user_id: owner
    }]);
    const own = randomUUID();
    await insertKnowledgeItem(db.pool, {
      id: own,
      spaceId: space,
      title: 'Own',
      content: 'own',
      ownerUserId: owner,
      createdByUserId: owner,
      projectId: project
    });
    r.readAudit = async port => {
      await port.recordReads('space_object', [own]);
    };
    expect((await core(r).execute(r.definition.id, {
      name: 'read'
    }, actor(), 'own')).http_status).toBe(200);
    expect((await db.pool.query('SELECT id FROM content_access_logs WHERE resource_id=$1', [own])).rows).toHaveLength(0);
  });
});
describe('durable effects and post-commit delivery', () => {
  it('commits durable Job intent with the domain mutation and ignores failed notification without repeating writes', async () => {
    let notified = 0;
    const r = registration(async (tx, input, a) => {
      const result = await update(tx, input, a);
      await new PgJobQueueRepository(tx).enqueue({
        job_type: 'operation_fixture',
        space_id: space,
        user_id: owner,
        payload: {
          operation_id: operation
        }
      });
      return result;
    });
    r.afterCommit = async () => {
      notified++;
      throw new Error('lost notification');
    };
    const engine = core(r),
      key = randomUUID();
    expect((await engine.execute(r.definition.id, {
      name: 'queued'
    }, actor(), 'one', key)).http_status).toBe(200);
    expect((await engine.execute(r.definition.id, {
      name: 'queued'
    }, actor(), 'two', key)).replayed).toBe(true);
    expect(notified).toBe(1);
    expect((await db.pool.query("SELECT id FROM jobs WHERE space_id=$1 AND job_type='operation_fixture'", [space])).rows).toHaveLength(1);
  });
  it('rolls back status writes when required Job enqueue fails', async () => {
    await db.pool.query(`CREATE FUNCTION reject_operation_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected enqueue refusal' USING ERRCODE='08006'; END $$`);
    await db.pool.query('CREATE TRIGGER reject_operation_job BEFORE INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION reject_operation_job()');
    try {
      const r = registration(async (tx, input, a) => {
        await update(tx, input, a);
        await new PgJobQueueRepository(tx).enqueue({
          job_type: 'operation_fixture',
          space_id: space,
          user_id: owner,
          payload: {}
        });
        return {
          name: 'bad',
          version: 1
        };
      });
      expect((await core(r).execute(r.definition.id, {
        name: 'never'
      }, actor(), 'job', randomUUID())).http_status).toBe(503);
      expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1', [operation])).rows[0].title).toBe('Research');
      expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1', [space])).rows).toHaveLength(0);
    } finally {
      await db.pool.query('DROP TRIGGER reject_operation_job ON jobs');
      await db.pool.query('DROP FUNCTION reject_operation_job()');
    }
  });
});
describe('origin-gated canonical acceptance', () => {
  it('satisfies only its frozen unattended gate after canonical approval even when the requesting Run finished', async () => {
    const agent = randomUUID(),
      run = randomUUID();
    await seedRun(db.pool, {
      id: run,
      space,
      owner,
      agent,
      version: randomUUID()
    });
    await db.pool.query("UPDATE runs SET status='running',trigger_origin='autonomous',instructed_by_user_id=$2,permission_snapshot_json=$3::jsonb WHERE id=$1", [run, owner, JSON.stringify({
      tool_grants: [{
        action_id: 'task.create'
      }]
    })]);
    const actor = await runActor(db.pool, (await db.pool.query<RunRecord>('SELECT * FROM runs WHERE id=$1', [run])).rows[0]);
    const fixture = approvalFixture(),
      r = fixture.r;
    r.definition = {
      ...r.definition,
      id: 'task.create',
      policy_action: 'task.create',
      gate_class: null,
      allowed_actor_types: ['agent'],
      visibility: new Set(['agent_tool'])
    };
    r.approval = {
      ...r.approval!,
      mode: 'blocked_command',
      gate: {
        kind: 'unattended_origin',
        policy_rule_id: 'unattended_project_write_require_approval'
      }
    };
    const engine = core(r),
      registry = new ProposalApplierRegistry();
    registry.register('project_brief_publish', async ({
      db: tx,
      proposal
    }) => ({
      result_type: 'project_brief_version',
      result: (await update(tx, {
        name: proposal.payload_json?.name
      }, actor)) as Record<string, unknown>
    }));
    const pending = await engine.execute(r.definition.id, {
      name: 'approved once'
    }, actor, 'scheduled', randomUUID());
    expect(pending.http_status).toBe(202);
    const id = (pending.body as {
      proposal_id: string;
    }).proposal_id;
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [run]);
    await operationProposalService(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri
    }), registry, engine.registrations).accept(id, {
      spaceId: space,
      userId: owner
    });
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0].state).toBe('succeeded');
    expect((await db.pool.query('SELECT status FROM runs WHERE id=$1', [run])).rows[0].status).toBe('succeeded');
  });
  it('rolls back deterministic approved business failure and records failed plus superseded atomically', async () => {
    const {
        r,
        engine
      } = approvalFixture(),
      registry = new ProposalApplierRegistry();
    registry.register('project_brief_publish', async ({
      db: tx
    }) => {
      await update(tx, {
        name: 'never'
      }, actor());
      throw new OperationBusinessError('operation_conflict', 409, 'projects');
    });
    const key = randomUUID(),
      pending = await engine.execute(r.definition.id, {
        name: 'never'
      }, actor(), 'pending', key),
      id = (pending.body as {
        proposal_id: string;
      }).proposal_id;
    await operationProposalService(loadConfig({
      SERVER_DATABASE_URL: db.connectionUri
    }), registry, engine.registrations).accept(id, {
      spaceId: space,
      userId: owner
    });
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0].state).toBe('failed');
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1', [id])).rows[0].status).toBe('superseded');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1', [operation])).rows[0].title).toBe('Research');
    expect((await engine.execute(r.definition.id, {
      name: 'never'
    }, actor(), 'replay', key)).body).toMatchObject({
      error: {
        code: 'operation_conflict'
      }
    });
  });
});
describe('transaction ownership escape prevention', () => {
  it('refuses the canonical independent pool lookup inside migrated business execution', async () => {
    const r = registration(async (tx, input, a) => {
      await update(tx, input, a);
      await getDbPool(db.connectionUri).query("UPDATE projects SET name='escaped' WHERE id=$1", [project]);
      return {
        name: 'bad',
        version: 1
      };
    });
    expect((await core(r).execute(r.definition.id, {
      name: 'never'
    }, actor(), 'escape', randomUUID())).http_status).toBe(500);
    expect((await db.pool.query('SELECT name FROM projects WHERE id=$1', [project])).rows[0].name).toBe('Research');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1', [operation])).rows[0].title).toBe('Research');
  });
});

describe('mapped applier transaction ownership',()=>{
 it('refuses applier COMMIT and keeps both request and Proposal pending without a partial write',async()=>{
  const {r,engine}=approvalFixture(),registry=new ProposalApplierRegistry();
  registry.register('project_brief_publish',async({db:tx})=>{await update(tx,{name:'never'},actor());await tx.query('COMMIT');return {result_type:'project_brief_version',result:{name:'bad',version:1}};});
  const key=randomUUID(),pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
  await expect(operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,engine.registrations).accept(id,{spaceId:space,userId:owner})).rejects.toThrow('transaction control refused');
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
  expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('pending');
  expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
 });
});

describe('recovered operation contract boundaries',()=>{
 it('rejects ABORT without losing the core transaction',async()=>{
  const r=registration(async(tx,input,a)=>{await expect(tx.query('ABORT')).rejects.toThrow('transaction control refused');return update(tx,input,a);});
  expect((await core(r).execute(r.definition.id,{name:'still atomic'},actor(),'abort',randomUUID())).http_status).toBe(200);
 });
 it('supersedes a changed approval mapping instead of interpreting the old pending request with it',async()=>{
  const {r,engine}=approvalFixture(),key=randomUUID();
  const pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
  const changed={...r,approval:{...r.approval!,requiresLiveRun:true,mode:'blocked_command' as const,gate:{kind:'hard_gate' as const,gate_class:'direction' as const,policy_rule_id:'registry_default'}}};
  const registry=new ProposalApplierRegistry();
  registry.register('project_brief_publish',async()=>{throw new Error('must not apply');});
  const service=operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,new Map([[r.definition.id,changed]]));
  expect(await service.accept(id,{spaceId:space,userId:owner})).toMatchObject({proposal:{id,status:'superseded'},result_type:'operation_failure',result:{error:{code:'operation_approval_superseded'}}});
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('superseded');
 });
});

describe('approval requester binding',()=>{
 it('refuses a frozen requester that no longer matches the reserved identity namespace',async()=>{
  const {r,engine}=approvalFixture(),key=randomUUID(),other=randomUUID();await seedSpaceMember(db.pool,{space,user:other});
  r.authorize=async()=>{};
  const pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
  const stored=(await db.pool.query('SELECT frozen_json FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].frozen_json;
  stored.actor.principal.id=other;stored.actor.on_behalf_of_user_id=other;
  await db.pool.query('UPDATE operation_idempotency SET frozen_json=$2::jsonb WHERE proposal_id=$1',[id,JSON.stringify(stored)]);
  const registry=new ProposalApplierRegistry();registry.register('project_brief_publish',async()=>{throw new Error('must not apply');});
  await expect(operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,engine.registrations).accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_approval_state_inconsistent'});
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
 });
});


describe('review regressions: independent audits and compatibility', () => {
  it('preserves operation-policy denial and proposal.apply failure audits after acceptance rolls back', async () => {
    const {r, engine, service} = approvalFixture();
    r.definition = {...r.definition, policy_action: 'runtime.execute'};
    let active = true;
    r.policyContext = () => ({agent_status: active ? 'active' : 'paused'});
    const pending = await engine.execute(r.definition.id, {name: 'never'}, actor(), 'pending', randomUUID());
    expect(pending.http_status).toBe(202);
    const id = (pending.body as {proposal_id:string}).proposal_id;
    active = false;
    await expect(service.accept(id, {spaceId:space, userId:owner})).rejects.toMatchObject({statusCode:403});
    const audits = (await db.pool.query('SELECT action,decision,metadata_json FROM policy_decision_records WHERE proposal_id=$1 ORDER BY action', [id])).rows;
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({action:'proposal.apply', metadata_json:expect.objectContaining({operation_outcome:'failed'})}),
      expect.objectContaining({action:'runtime.execute', decision:'deny', metadata_json:expect.objectContaining({operation_outcome:'failed'})}),
    ]));
    expect(JSON.stringify(audits)).not.toContain('never');
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1', [id])).rows[0].state).toBe('pending_approval');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
  });

  it('preserves canonical proposal.apply denial independently of the rejected transaction', async () => {
    const {r,engine,service} = approvalFixture();
    const pending = await engine.execute(r.definition.id,{name:'never'},actor(),'pending',randomUUID());
    const id = (pending.body as {proposal_id:string}).proposal_id;
    await db.pool.query(`UPDATE proposals SET payload_json=payload_json||'{"is_approved":true}'::jsonb WHERE id=$1`,[id]);
    let denied: unknown;
    try { await service.accept(id,{spaceId:space,userId:owner}); } catch(error) { denied=error; }
    expect(denied).toMatchObject({statusCode:403});
    const audits=(await db.pool.query("SELECT decision,metadata_json FROM policy_decision_records WHERE proposal_id=$1 AND action='proposal.apply'",[id])).rows;
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({decision:'deny',metadata_json:{operation_outcome:'failed'}});
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('pending');
  });

  it('completes concurrent content queries with every small data-pool slot held', async () => {
    await closeDbPool(db.connectionUri);
    const data = getDbPool(db.connectionUri);
    data.options.max = 2;
    const other=randomUUID(), resource=randomUUID();
    await seedSpaceMember(db.pool,{space,user:other});
    await insertKnowledgeItem(db.pool,{id:resource,spaceId:space,title:'Shared',content:'body',ownerUserId:other,createdByUserId:other,projectId:project});
    let arrived=0, release!:()=>void;
    const both=new Promise<void>(resolve=>{release=resolve;});
    const r=registration(async()=>({name:'body',version:1}),'query'), resolve=r.resolve;
    r.resolve=async(...args)=>{if(++arrived===2)release();await both;return resolve(...args);};
    r.readKind='content';
    r.readAudit=async audit=>{await audit.recordReads('space_object',[resource]);};
    const engine=new OperationExecutor(data,loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[r]);
    const results=await Promise.all([1,2].map(n=>engine.execute(r.definition.id,{name:'read'},actor(),String(n))));
    expect(results.map(r=>r.http_status)).toEqual([200,200]);
    expect((await db.pool.query('SELECT id FROM content_access_logs WHERE resource_id=$1',[resource])).rows).toHaveLength(2);
    expect(data.waitingCount).toBe(0);
  });

  it('reports missing-Proposal pending requests as inconsistent without discarding evidence', async () => {
    const {r,engine}=approvalFixture();
    const pending=await engine.execute(r.definition.id,{name:'keep'},actor(),'pending',randomUUID());
    const id=(pending.body as {proposal_id:string}).proposal_id;
    // Simulate legacy corruption only in the shared fixture database; restore trigger mode on commit.
    await withTransaction(db.pool,async tx=>{
      await tx.query('SET LOCAL session_replication_role=replica');
      await tx.query('DELETE FROM proposals WHERE id=$1',[id]);
    });
    expect(await pruneOperationRequests(db.pool)).toMatchObject({inconsistent:1});
    expect((await db.pool.query('SELECT state,frozen_json FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0]).toMatchObject({state:'pending_approval',frozen_json:expect.any(Object)});
  });

  it('joins the real note writer and its retrieval savepoint, while refusing outer rollback and multi-statements', async () => {
    let note='';
    const r=registration(async tx=>{
      await expect(tx.query('ROLLBACK TO SAVEPOINT operation_work')).rejects.toThrow('not owned');
      await expect(tx.query('SELECT 1; COMMIT')).rejects.toThrow('control refused');
      const literal=await tx.query<{value:string}>(`SELECT ';COMMIT' AS value /* ; ignored */`);
      expect(literal.rows[0].value).toBe(';COMMIT');
      expect((await tx.query<{value:string}>(`SELECT $$;ROLLBACK$$ AS value`)).rows[0].value).toBe(';ROLLBACK');
      const created=await withNoteWrites(tx,scope=>scope.create({spaceId:space,actor:{userId:owner},title:'Savepoint note',doc:{type:'doc',content:[]},primaryProjectId:project}));
      note=created.id;
      return {name:note,version:created.version};
    });
    expect((await core(r).execute(r.definition.id,{name:'note'},actor(),'note',randomUUID())).http_status).toBe(200);
    expect((await db.pool.query("SELECT object_id FROM retrieval_objects WHERE space_id=$1 AND object_type='note' AND object_id=$2",[space,note])).rows).toHaveLength(1);
  });

  it('sanitizes input errors before domain execution, including custom validator messages',async()=>{
    let calls=0;
    const r=registration(async()=>{calls++;return {name:'never',version:1};});
    r.definition={...r.definition,input_schema:z.object({name:z.string().refine(()=>false,'PRIVATE_VALIDATOR_VALUE')}).strict()};
    const result=await core(r).execute(r.definition.id,{name:'PRIVATE_INPUT',PRIVATE_KEY:'SECRET'},actor(),'bad-input',randomUUID());
    expect(result.http_status).toBe(422);
    expect(result.body).toMatchObject({error:{code:'operation_invalid_input',metadata:{fields:expect.arrayContaining([{field:'name',code:'custom'}]),guidance:expect.stringContaining('rainver describe')}}});
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect(calls).toBe(0);
  });

  it.each([409,422] as const)('keeps explicitly classified domain %s safe, atomic and replayable', async status=>{
    let calls=0;
    const r=registration(async(tx,input,a)=>{calls++;await update(tx,input,a);throw new HttpError(status,'PRIVATE exception',{code:'fixture_rejected',secret:'PRIVATE body'});});
    r.classifyError=error=>error instanceof HttpError && error.statusCode===status && (error.responseBody as {code?:string})?.code==='fixture_rejected'
      ? new OperationBusinessError(status===409?'operation_conflict':'operation_invalid_input',status,'project_operations') : undefined;
    const engine=core(r),key=randomUUID();
    for(const request of ['first','retry']) {
      const result=await engine.execute(r.definition.id,{name:'never'},actor(),request,key);
      expect(result.http_status).toBe(status);
      expect(JSON.stringify(result)).not.toContain('PRIVATE');
    }
    expect(calls).toBe(1);
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
    const unknown=registration(async()=>{throw new HttpError(422,'PRIVATE unknown');});
    unknown.classifyError=r.classifyError;
    const result=await core(unknown).execute(unknown.definition.id,{name:'bad'},actor(),'unknown',randomUUID());
    expect(result.http_status).toBe(500);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect((await db.pool.query('SELECT id FROM policy_decision_records WHERE id=$1',[result.policy_decision_record_id])).rows).toHaveLength(1);
  });

  it('keeps Agent lifecycle, replay and refusal RunEvents across the core/legacy boundary', async()=>{
    const agent=randomUUID(),runId=randomUUID();
    await seedRun(db.pool,{id:runId,space,owner,agent,version:randomUUID()});
    const r=registration(update),config=loadConfig({SERVER_DATABASE_URL:db.connectionUri});
    r.definition={...r.definition,allowed_actor_types:['agent'],visibility:new Set(['agent_tool'])};
    await db.pool.query("UPDATE runs SET status='running',instructed_by_user_id=$2,permission_snapshot_json=$3::jsonb WHERE id=$1",[runId,owner,JSON.stringify({tool_grants:[{action_id:r.definition.id}]})]);
    const run=(await db.pool.query<RunRecord>('SELECT * FROM runs WHERE id=$1',[runId])).rows[0] as import('../src/modules/runs/repository.js').AgentRunRecord;
    const engine=core(r),call={id:randomUUID(),name:r.definition.id,arguments:{name:'Agent'}};
    const invoke=(a:Parameters<OperationExecutor['execute']>[2])=>engine.execute(call.name,call.arguments,a,call.id,call.id);
    expect((await dispatchRunOperation(config,run,call,r.definition,invoke)).httpStatus).toBe(200);
    expect((await dispatchRunOperation(config,run,call,r.definition,invoke)).body).toMatchObject({replayed:true});
    const invalid={...call,id:randomUUID(),arguments:{name:42}};
    expect((await dispatchRunOperation(config,run,invalid,r.definition,invoke)).httpStatus).toBe(422);
    await db.pool.query("UPDATE runs SET permission_snapshot_json='{}'::jsonb WHERE id=$1",[runId]);
    expect((await dispatchRunOperation(config,run,{...call,id:randomUUID()},r.definition,invoke)).httpStatus).toBe(403);
    // The actual transport's opt-in branch must also record a refusal for the user-only catalog.
    await new CliAgentToolTransport(config).call(run,{id:randomUUID(),name:'system.actions.list',arguments:{}});
    const events=(await db.pool.query('SELECT event_type,error_code,metadata_json FROM run_events WHERE run_id=$1 ORDER BY created_at,id',[runId])).rows;
    expect(events.filter(e=>e.event_type==='action_invoked')).toHaveLength(2);
    expect(events.filter(e=>e.event_type==='action_completed')).toHaveLength(5);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({error_code:'operation_invalid_input'}),expect.objectContaining({error_code:'operation_not_granted'})]));
    expect((await db.pool.query('SELECT version FROM project_operations WHERE id=$1',[operation])).rows[0].version).toBe(3);
  });
});


describe('audit recovery transaction ownership',()=>{
  it('does not duplicate a committed audit when the transaction owner loses its success response',async()=>{
    const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri}), marker=randomUUID();
    await expect(withPolicyAuditRecovery(db.connectionUri,async()=>{
      await withTransaction(db.pool,async tx=>{
        const policy=await enforce({...config,auditTransaction:tx},await loadActionRegistry(),{
          action:'runtime.execute',actor_type:'user',actor_id:owner,space_id:space,resource_space_id:space,
          resource_type:'project',resource_id:project,force_record:true,metadata_json:{operation_request_id:marker}
        });
        expect(policy.status).toBe('allow');
      });
      throw new Error('simulated lost commit response');
    })).rejects.toThrow('simulated');
    const audits=(await db.pool.query("SELECT metadata_json FROM policy_decision_records WHERE metadata_json->>'operation_request_id'=$1",[marker])).rows;
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata_json.operation_outcome).toBeUndefined();
  });

  it('refuses mapped external-transaction acceptance without a recovery owner',async()=>{
    const {r,engine,service}=approvalFixture();
    const pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',randomUUID());
    const id=(pending.body as {proposal_id:string}).proposal_id;
    await expect(withTransaction(db.pool,tx=>service.acceptInTransaction(tx,id,{spaceId:space,userId:owner}))).rejects.toMatchObject({statusCode:503});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
  });
});


describe('joined service failure compatibility',()=>{
  it('contains a real note retrieval SQL failure without poisoning the core transaction',async()=>{
    await db.pool.query(`CREATE FUNCTION reject_note_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected projection failure'; END $$`);
    await db.pool.query('CREATE TRIGGER reject_note_projection BEFORE INSERT ON retrieval_objects FOR EACH ROW EXECUTE FUNCTION reject_note_projection()');
    let note='';
    try {
      const r=registration(async(tx,input,a)=>{
        note=(await withNoteWrites(tx,scope=>scope.create({spaceId:space,actor:{userId:owner},title:'Resilient',doc:{type:'doc',content:[]},primaryProjectId:project}))).id;
        return update(tx,input,a);
      });
      expect((await core(r).execute(r.definition.id,{name:'Committed'},actor(),'note-failure',randomUUID())).http_status).toBe(200);
      expect((await db.pool.query('SELECT title FROM space_objects WHERE id=$1',[note])).rows[0].title).toBe('Resilient');
      expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Committed');
      expect((await db.pool.query('SELECT object_id FROM retrieval_objects WHERE object_id=$1',[note])).rows).toHaveLength(0);
    } finally {
      await db.pool.query('DROP TRIGGER reject_note_projection ON retrieval_objects');
      await db.pool.query('DROP FUNCTION reject_note_projection()');
    }
  });
  it.each([409,422] as const)('classifies approved domain HttpError %s through the same safe registration',async status=>{
    const {r,engine}=approvalFixture(),registry=new ProposalApplierRegistry();
    r.classifyError=error=>error instanceof HttpError && error.statusCode===status && (error.responseBody as {code?:string})?.code==='fixture_domain_failure'
      ? new OperationBusinessError(status===409?'operation_conflict':'operation_invalid_input',status,'project_operations') : undefined;
    registry.register('project_brief_publish',async({db:tx})=>{await update(tx,{name:'Never'},actor());throw new HttpError(status,'PRIVATE exception',{code:'fixture_domain_failure',secret:'PRIVATE'});});
    const pending=await engine.execute(r.definition.id,{name:'Never'},actor(),'pending',randomUUID());
    const id=(pending.body as {proposal_id:string}).proposal_id;
    const result=await operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,engine.registrations).accept(id,{spaceId:space,userId:owner});
    expect(result).toMatchObject({result_type:'operation_failure'});
    const stored=(await db.pool.query('SELECT state,http_status,result_json FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0];
    expect(stored).toMatchObject({state:'failed',http_status:status});
    expect(JSON.stringify(stored)).not.toContain('PRIVATE');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
  });
});


it('recovers an aborted policy denial under its original known decision id',async()=>{
  let denialId: string | null | undefined;
  const config=loadConfig({SERVER_DATABASE_URL:db.connectionUri});
  await expect(withPolicyAuditRecovery(db.connectionUri,()=>withTransaction(db.pool,async tx=>{
    const result=await enforce({...config,auditTransaction:tx},await loadActionRegistry(),{
      action:'runtime.execute',actor_type:'user',actor_id:owner,space_id:space,resource_space_id:space,
      force_record:true,context:{agent_status:'paused'}
    });
    expect(result.status).toBe('blocked');
    denialId=result.policy_decision_record_id;
    throw new Error('denial rollback');
  }))).rejects.toThrow('denial rollback');
  expect(denialId).toBeTruthy();
  expect((await db.pool.query('SELECT decision,metadata_json FROM policy_decision_records WHERE id=$1',[denialId])).rows[0]).toMatchObject({decision:'deny',metadata_json:{operation_outcome:'failed'}});
});


it('keeps terminal cleanup independent of corrupt pending reconciliation budget',async()=>{
  const fixture=approvalFixture();
  const pending=await fixture.engine.execute(fixture.r.definition.id,{name:'pending'},actor(),'pending',randomUUID());
  await db.pool.query("UPDATE proposals SET status='accepted' WHERE id=$1",[(pending.body as {proposal_id:string}).proposal_id]);
  const r=registration(update);
  await core(r).execute(r.definition.id,{name:'terminal'},actor(),'terminal',randomUUID());
  await db.pool.query("UPDATE operation_idempotency SET terminal_at=now()-interval '8 days' WHERE space_id=$1 AND state='succeeded'",[space]);
  expect(await pruneOperationRequests(db.pool,1)).toMatchObject({deleted:1,inconsistent:1});
});
it('refuses leaking default transaction session settings through a pooled operation port',async()=>{
  const r=registration(async tx=>{
    for(const sql of ["SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY","SET default_transaction_read_only=on","SET SESSION default_transaction_isolation='serializable'","RESET default_transaction_read_only","RESET ALL","SELECT set_config('default_transaction_read_only','on',false)"])
      await expect(tx.query(sql)).rejects.toThrow('session settings refused');
    await expect(tx.query(String.raw`SELECT pg_catalog.U&"set\005fconfig"('application_name','leak',false)`)).rejects.toThrow('identifiers refused');
    for (const sql of [
      `UPDATE pg_settings SET setting='on' WHERE name='default_transaction_read_only'`,
      `UPDATE pg_catalog."pg_settings" SET setting='public' WHERE name='search_path'`,
      `WITH settings AS (UPDATE pg_settings SET setting='leak' WHERE name='application_name') SELECT 1`,
      'SELECT setseed(0.5)',
      'SELECT pg_catalog."setseed"(0.5)',
    ]) await expect(tx.query(sql)).rejects.toThrow('session settings refused');
    return {name:'safe',version:1};
  });
  expect((await core(r).execute(r.definition.id,{name:'safe'},actor(),'session',randomUUID())).http_status).toBe(200);
});

it('recovers core failure audit with its original transactional decision id',async()=>{
  let original='';
  const r=registration(async tx=>{
    original=(await tx.query<{id:string}>('SELECT id FROM policy_decision_records WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1',[space])).rows[0].id;
    throw new Error('private failure');
  });
  const response=await core(r).execute(r.definition.id,{name:'bad'},actor(),'failure',randomUUID());
  expect(response.http_status).toBe(500);expect(response.policy_decision_record_id).toBe(original);
  expect((await db.pool.query('SELECT id FROM policy_decision_records WHERE space_id=$1',[space])).rows).toHaveLength(1);
});


describe('final acceptance: canonical approval races and compatibility',()=>{
  it('serializes concurrent accept/reject and replays an accepted result without a second applier call',async()=>{
    const {r,engine}=approvalFixture(),registry=new ProposalApplierRegistry();
    let enter!:()=>void,release!:()=>void,calls=0;
    const entered=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
    registry.register('project_brief_publish',async({db:tx,proposal})=>{calls++;enter();await gate;return {result_type:'project_brief_version',result:await update(tx,{name:proposal.payload_json?.name},actor()) as Record<string,unknown>};});
    const service=operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,engine.registrations),key=randomUUID();
    const pending=await engine.execute(r.definition.id,{name:'approved once'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
    const accepting=service.accept(id,{spaceId:space,userId:owner});await entered;
    try {
      await expect(service.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'idempotency_in_progress',httpStatus:409,retryable:true});
      await expect(service.reject(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'idempotency_in_progress',httpStatus:409,retryable:true});
    } finally {release();}
    await accepting;
    expect(await service.accept(id,{spaceId:space,userId:owner})).toBeNull();
    expect((await engine.execute(r.definition.id,{name:'approved once'},actor(),'lost-response-retry',key)).body).toMatchObject({data:{name:'approved once'}});
    expect(calls).toBe(1);
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('accepted');
  });
  it('approval output failure rolls back domain, decision and request together, then a valid retry applies once',async()=>{
    const {r,engine}=approvalFixture(),registry=new ProposalApplierRegistry(),key=randomUUID();
    const pending=await engine.execute(r.definition.id,{name:'atomic'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
    registry.register('project_brief_publish',async({db:tx})=>{await update(tx,{name:'must rollback'},actor());return {result_type:'project_brief_version',result:{private:'invalid'}};});
    const service=operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),registry,engine.registrations);
    await expect(service.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_invalid_output'});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('pending');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
    const valid=new ProposalApplierRegistry();valid.register('project_brief_publish',async({db:tx})=>({result_type:'project_brief_version',result:await update(tx,{name:'atomic'},actor()) as Record<string,unknown>}));
    await operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),valid,engine.registrations).accept(id,{spaceId:space,userId:owner});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('succeeded');
  });
  it('missing mapping or revoked requester cannot consume pending approval; a version drift supersedes atomically',async()=>{
    const {r,engine,service}=approvalFixture(),key=randomUUID();
    const pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
    const missingRegistry=new ProposalApplierRegistry();missingRegistry.register('project_brief_publish',async()=>{throw new Error('missing mapping must not apply');});
    const empty=operationProposalService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),missingRegistry,new Map());
    await expect(empty.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_approval_mapping_unavailable'});
    await db.pool.query("UPDATE space_memberships SET status='inactive' WHERE space_id=$1 AND user_id=$2",[space,owner]);
    await expect(service.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_not_found'});
    await db.pool.query("UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2",[space,owner]);
    r.definition={...r.definition,version:r.definition.version+1};
    await service.accept(id,{spaceId:space,userId:owner});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('superseded');
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('superseded');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
  });
  it('incompatible operation versions and redacted receipts never reexecute business work',async()=>{
    let calls=0;const r=registration(async(...args)=>{calls++;return update(...args);}),key=randomUUID();
    const engine=core(r);await engine.execute(r.definition.id,{name:'once'},actor(),'first',key);
    expect((await engine.execute(r.definition.id,{name:'once'},actor(),'wrong-version',key,99)).http_status).toBe(422);
    const newer={...r,definition:{...r.definition,version:2}};
    expect((await core(newer).execute(r.definition.id,{name:'once'},actor(),'unsupported',key)).body).toMatchObject({error:{code:'operation_version_unsupported'}});
    await db.pool.query('UPDATE operation_idempotency SET result_json=NULL WHERE space_id=$1',[space]);
    expect((await engine.execute(r.definition.id,{name:'once'},actor(),'redacted',key)).http_status).toBe(410);expect(calls).toBe(1);
  });
});


it('expiry cleanup and canonical decision use the same non-waiting key order',async()=>{
  const {r,engine,service}=approvalFixture(),key=randomUUID();
  const pending=await engine.execute(r.definition.id,{name:'expire'},actor(),'pending',key),id=(pending.body as {proposal_id:string}).proposal_id;
  await db.pool.query("UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1",[id]);
  const row=(await db.pool.query('SELECT * FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0];
  const scope=[row.space_id,row.principal_kind,row.principal_id,row.on_behalf,row.authority_scope_id,row.operation_id,row.idempotency_key] as string[];
  let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>{enter=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const holder=withTransaction(db.pool,async tx=>{await reserve(tx,scope);enter();await gate;});await entered;
  try {
    await pruneOperationRequests(db.pool);
    await expect(service.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'idempotency_in_progress'});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
  } finally {release();await holder;}
  await pruneOperationRequests(db.pool);expect(await service.accept(id,{spaceId:space,userId:owner})).toBeNull();
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('expired');
  expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
});
it('a mapped supersession transition and its request reconcile commit or roll back together',async()=>{
  const {r,engine}=approvalFixture();
  const pending=await engine.execute(r.definition.id,{name:'never'},actor(),'pending',randomUUID()),id=(pending.body as {proposal_id:string}).proposal_id;
  const row=(await db.pool.query('SELECT * FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0];
  const scope=[row.space_id,row.principal_kind,row.principal_id,row.on_behalf,row.authority_scope_id,row.operation_id,row.idempotency_key] as string[];
  const transition=async(tx:Parameters<OperationRegistration['execute']>[0])=>{const locked=await reserve(tx,scope);await tx.query("UPDATE proposals SET status='superseded' WHERE id=$1",[id]);await reconcile(tx,locked!);};
  await expect(withTransaction(db.pool,async tx=>{await transition(tx);throw new Error('rollback');})).rejects.toThrow('rollback');
  expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('pending');
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
  await withTransaction(db.pool,transition);
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('superseded');
});
it('content query withdraws a previously allowed Source and records B11 only for released content',async()=>{
  const other=randomUUID(),connection=randomUUID();await seedSpaceMember(db.pool,{space,user:other});
  await seedArxivSourceChain(db.pool,{space,owner:other,connector:randomUUID(),connection,channel:randomUUID(),now:new Date().toISOString()});
  await db.pool.query("UPDATE source_connections SET visibility='space_shared',policy_json=policy_json||jsonb_build_object('source_egress_configured',true),consent_json=consent_json||jsonb_build_object('allowed_reader_user_ids',jsonb_build_array($2::text),'allow_space_admins',false) WHERE id=$1",[connection,owner]);
  const r=registration(async tx=>({name:(await tx.query<{name:string}>('SELECT name FROM source_connections WHERE id=$1',[connection])).rows[0].name,version:1}),'query');
  r.readKind='content';
  r.authorize=async tx=>{if(await contentDecisionFromDb(tx,{spaceId:space,userId:owner},'source_connection',connection,{includeOversight:false})!=='full')throw hidden();await assertSourceEgressAllowedForDestination(tx,(await tx.query<SourceConnectionRow>('SELECT * FROM source_connections WHERE id=$1',[connection])).rows[0],'local_provider');};
  r.readAudit=async audit=>{await audit.recordReads('source_connection',[connection]);};
  const engine=core(r);expect((await engine.execute(r.definition.id,{name:'read'},actor(),'before')).http_status).toBe(200);
  await db.pool.query("UPDATE source_connections SET consent_json=consent_json||jsonb_build_object('allow_local_provider_egress',false,'allow_external_model_egress',false) WHERE id=$1",[connection]);
  const blocked=await engine.execute(r.definition.id,{name:'read'},actor(),'after');expect(blocked.http_status).toBe(404);expect(blocked.body).not.toHaveProperty('data');
  await db.pool.query("UPDATE source_connections SET visibility='private',consent_json=consent_json||jsonb_build_object('allow_local_provider_egress',true) WHERE id=$1",[connection]);
  expect((await engine.execute(r.definition.id,{name:'read'},actor(),'audience-narrowed')).http_status).toBe(404);
  expect((await db.pool.query('SELECT id FROM content_access_logs WHERE resource_id=$1',[connection])).rows).toHaveLength(1);
});
it('production composition enables no approval mapping and legacy metadata cannot open generic writes',async()=>{
  __setAuthIdentityForTests({spaceId:space,userId:owner});
  const app=buildModuleServer(loadConfig({SERVER_DATABASE_URL:db.connectionUri}),[systemActionsModule]);
  try {
    for(const definition of SYSTEM_ACTION_REGISTRY.filter(d=>d.proposal_type && !d.execution)) {
      const response=await app.inject({method:'POST',url:`/api/v1/actions/${definition.id}`,headers:{'idempotency-key':randomUUID()},payload:{}});
      expect(response.statusCode,definition.id).toBe(404);
    }
    const catalog=(await app.inject({method:'GET',url:'/api/v1/queries/system.actions.list'})).json();
    expect(catalog.data.actions.map((a:{id:string})=>a.id).sort()).toEqual(ENABLED_USER_OPERATIONS);
  } finally {await app.close();}
});


it('query policy denial persists independently and never executes its reader',async()=>{
  let called=false;const r=registration(async()=>{called=true;return {name:'secret',version:1};},'query');
  r.definition={...r.definition,policy_action:'runtime.execute'};r.policyContext=()=>({agent_status:'paused'});
  const denied=await core(r).execute(r.definition.id,{name:'read'},actor(),'query-denied');
  expect(denied.http_status).toBe(403);expect(called).toBe(false);expect(denied.body).not.toHaveProperty('data');
  expect((await db.pool.query("SELECT decision FROM policy_decision_records WHERE space_id=$1",[space])).rows).toEqual([{decision:'deny'}]);
});
it('tells a person who may change the target that a policy refused it, and tells anyone else nothing',async()=>{
  const stranger=randomUUID();await seedSpaceMember(db.pool,{space,user:stranger});
  let wrote=false;const r=registration(async()=>{wrote=true;return {name:'x',version:1};});
  r.definition={...r.definition,policy_action:'runtime.execute'};r.policyContext=()=>({agent_status:'paused'});
  const authorize=r.authorize;r.authorize=async(...args)=>{try{await authorize(...args);}catch{throw hidden();}};
  const run=(user:string)=>core(r).execute(r.definition.id,{name:'PRIVATE words'},sessionActor({spaceId:space,userId:user}),randomUUID(),randomUUID());
  const denied=await run(owner);
  expect(denied).toMatchObject({http_status:403,body:{error:{code:'operation_policy_denied',retryable:false,
    metadata:{code:'policy_denied',policy_rule_id:expect.any(String)}}}});
  expect((denied.body as any).error.message).toBe('You can access this object, but a policy does not allow this action from here. Nothing was changed.');
  expect(JSON.stringify(formatOperationForAgent(denied,'task.set_status'))).toContain('tell the person which action was refused');
  expect(JSON.stringify(denied.body)).not.toContain('PRIVATE');expect(JSON.stringify(denied.body)).not.toContain(project);
  // Without authority over the same target the answer never mentions a policy or the target.
  expect(await run(stranger)).toMatchObject({http_status:404,body:{error:{code:'operation_not_found',metadata:{}}}});
  // A rule whose existence is itself private stays hidden too.
  expect(policyDenied({policy_rule_id:'space_boundary'})).toMatchObject({code:'operation_not_found',httpStatus:404});
  expect(wrote).toBe(false);
});
it('mandatory approval audit failure leaves both pending and retries through canonical apply once',async()=>{
  const {r,engine,service}=approvalFixture();const pending=await engine.execute(r.definition.id,{name:'after audit restored'},actor(),'pending',randomUUID()),id=(pending.body as {proposal_id:string}).proposal_id;
  await db.pool.query("CREATE FUNCTION refuse_approval_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test approval audit unavailable'; END $$");
  await db.pool.query('CREATE TRIGGER refuse_approval_audit BEFORE INSERT ON policy_decision_records FOR EACH ROW EXECUTE FUNCTION refuse_approval_audit()');
  try {
    await expect(service.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({statusCode:500});
    expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('pending_approval');
    expect((await db.pool.query('SELECT status FROM proposals WHERE id=$1',[id])).rows[0].status).toBe('pending');
    expect((await db.pool.query('SELECT title FROM project_operations WHERE id=$1',[operation])).rows[0].title).toBe('Research');
  } finally {await db.pool.query('DROP TRIGGER refuse_approval_audit ON policy_decision_records');await db.pool.query('DROP FUNCTION refuse_approval_audit()');}
  await service.accept(id,{spaceId:space,userId:owner});
  expect((await db.pool.query('SELECT state FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0].state).toBe('succeeded');
});


it('isolates the same Agent/key by instructing person and reauthorizes a revoked replay',async()=>{
  const other=randomUUID(),agent=randomUUID(),firstRun=randomUUID(),secondRun=randomUUID(),version=randomUUID(),key=randomUUID();
  await seedSpaceMember(db.pool,{space,user:other});
  await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())",[randomUUID(),space,project,other]);
  await seedRun(db.pool,{id:firstRun,space,owner,agent,version});await seedRun(db.pool,{id:secondRun,space,owner:other,agent,version,existingAgent:true});
  const r=registration(update);r.definition={...r.definition,allowed_actor_types:['agent'],visibility:new Set(['agent_tool'])};
  for(const [id,user] of [[firstRun,owner],[secondRun,other]])await db.pool.query("UPDATE runs SET status='running',project_id=$2,instructed_by_user_id=$3,permission_snapshot_json=$4::jsonb WHERE id=$1",[id,project,user,JSON.stringify({tool_grants:[{action_id:r.definition.id}]})]);
  r.authorize=async(tx,_input,a)=>assertProjectWriterForMutation(tx,a.space_id,project,a.on_behalf_of_user_id!);
  const first=await runActor(db.pool,(await db.pool.query<RunRecord>('SELECT * FROM runs WHERE id=$1',[firstRun])).rows[0]);
  const second=await runActor(db.pool,(await db.pool.query<RunRecord>('SELECT * FROM runs WHERE id=$1',[secondRun])).rows[0]);
  const engine=core(r);
  expect((await engine.execute(r.definition.id,{name:'first-person'},first,'first',key)).http_status).toBe(200);
  expect((await engine.execute(r.definition.id,{name:'second-person'},second,'second',key)).http_status).toBe(200);
  expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE space_id=$1 AND idempotency_key=$2',[space,key])).rows).toHaveLength(2);
  expect((await engine.execute(r.definition.id,{name:'first-person'},first,'first-retry',key)).body).toMatchObject({data:{name:'first-person'}});
  await db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[project,other]);
  expect((await engine.execute(r.definition.id,{name:'second-person'},second,'revoked',key)).http_status).toBe(404);
});

it.each(["weekly", "manual"] as const)("synchronizes the Channel's collection tick when approving a %s source channel", async (frequency) => {
  if (!db.available) return;
  const channel = randomUUID();
  const connection = randomUUID();
  const now = new Date().toISOString();
  await seedArxivSourceChain(db.pool, { space, owner, connector: randomUUID(), connection, channel, now });
  const rule = frequency === "weekly" ? { frequency, weekday: 1, hour: 9, minute: 0 } : null;
  await db.pool.query("UPDATE source_connections SET status='paused' WHERE id=$1", [connection]);
  await db.pool.query(
    "UPDATE source_channels SET status='paused',fetch_frequency=$2,schedule_rule_json=$3::jsonb WHERE id=$1",
    [channel, frequency, JSON.stringify(rule)],
  );
  const proposal = await insertProposalRow(db.pool, {
    spaceId: space,
    proposalType: "source_channel_activation",
    title: "Activate source channel",
    rationale: "Verify scheduling after approval",
    payload: { source_channel_id: channel, draft_updated_at: now, action_id: "source.channel.propose_activation" },
    createdByUserId: owner,
    visibility: "space_shared",
  });

  const service = new PgProposalApplyService(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), createDefaultProposalApplierRegistry());
  expect(await service.accept(proposal.id, { spaceId: space, userId: owner })).not.toBeNull();

  const active = (await db.pool.query("SELECT status,updated_at FROM source_channels WHERE id=$1", [channel])).rows[0];
  expect(active?.status).toBe("active");
  const expected = computeNextCheckAt(frequency, active.updated_at, { scheduleRule: rule });
  const task = await db.pool.query(
    `SELECT t.status,t.user_id,t.next_run_at,g.agent_id FROM scheduler_tasks t JOIN source_goals g ON g.id::text=t.task_key
      WHERE t.task_type='source_goal_tick' AND g.legacy_channel_id=$1`,
    [channel],
  );
  // A manual Channel is collected only when asked; an Agent is never bound by approval.
  expect(task.rows).toEqual(expected ? [{ status: "active", user_id: owner, next_run_at: new Date(expected), agent_id: null }] : []);
});

describe('P5 canonical Proposal writer transitions',()=>{
 const pending=async(options:Parameters<typeof approvalFixture>[0]={},key:string=randomUUID())=>{
  const fixture=approvalFixture(options),response=await fixture.engine.execute(fixture.r.definition.id,{name:'Frozen work'},actor(),randomUUID(),key);
  expect(response.http_status,JSON.stringify(response.body)).toBe(202);
  return {...fixture,id:(response.body as {proposal_id:string}).proposal_id,key};
 };
 const link=async(id:string)=>(await db.pool.query('SELECT * FROM operation_idempotency WHERE proposal_id=$1',[id])).rows[0];
 const states=async(ids:string[])=>(await db.pool.query('SELECT id,status FROM proposals WHERE id=ANY($1::varchar[]) ORDER BY id',[ids])).rows;
 const cascade=async()=>{
  const channel=randomUUID();await seedArxivSourceChain(db.pool,{space,owner,connector:randomUUID(),connection:randomUUID(),channel,now:new Date().toISOString()});
  await db.pool.query("UPDATE source_channels SET status='paused' WHERE id=$1",[channel]);
  await db.pool.query("UPDATE source_connections SET status='paused' WHERE id=(SELECT source_connection_id FROM source_channels WHERE id=$1)",[channel]);
  const root=await pending({type:'source_channel_activation',channel},'z-root');
  const a=await pending({dependency:root.id},'a-child'),b=await pending({dependency:root.id},'b-child');
  return {root,a,b,channel};
 };
 it('canonical Source rejection atomically terminalizes every linked dependent request',async()=>{
  const {root,a,b,channel}=await cascade();
  const descendant=await pending({dependency:a.id},'c-grandchild');
  const service=new PgProposalApplyService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}), createDefaultProposalApplierRegistry());
  expect(await service.reject(root.id,{spaceId:space,userId:owner})).not.toBeNull();
  expect(await states([root.id,a.id,b.id])).toEqual(expect.arrayContaining([{id:root.id,status:'rejected'},{id:a.id,status:'superseded'},{id:b.id,status:'superseded'}]));
  expect((await link(root.id)).state).toBe('rejected');expect((await link(a.id)).state).toBe('superseded');expect((await link(b.id)).state).toBe('superseded');
  expect((await link(descendant.id)).state).toBe('superseded');expect((await states([descendant.id]))[0].status).toBe('superseded');
  expect((await db.pool.query('SELECT status FROM source_channels WHERE id=$1',[channel])).rows[0].status).toBe('archived');
 });
 it('rolls back Source cleanup and all Proposal/request cascade writes if one request transition fails',async()=>{
  const {root,a,b,channel}=await cascade();
  await db.pool.query("CREATE FUNCTION reject_transition() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state='superseded' THEN RAISE EXCEPTION 'transition rejected'; END IF; RETURN NEW; END $$");
  await db.pool.query('CREATE TRIGGER reject_transition BEFORE UPDATE ON operation_idempotency FOR EACH ROW EXECUTE FUNCTION reject_transition()');
  try{
   await expect(root.service.reject(root.id,{spaceId:space,userId:owner})).rejects.toThrow('transition rejected');
   expect((await states([root.id,a.id,b.id])).every(row=>row.status==='pending')).toBe(true);
   for(const id of [root.id,a.id,b.id])expect((await link(id)).state).toBe('pending_approval');
   expect((await db.pool.query('SELECT status FROM source_channels WHERE id=$1',[channel])).rows[0].status).toBe('paused');
  }finally{await db.pool.query('DROP TRIGGER reject_transition ON operation_idempotency');await db.pool.query('DROP FUNCTION reject_transition()');}
 });
 it('acquires every cascade key in sorted scope order before any Proposal row lock',async()=>{
  const {root,a,b}=await cascade(),rows=await Promise.all([link(root.id),link(a.id),link(b.id)]);
  const scope=(row:any)=>[row.space_id,row.principal_kind,row.principal_id,row.on_behalf,row.authority_scope_id,row.operation_id,row.idempotency_key];
  rows.sort((x,y)=>canonical(scope(x))<canonical(scope(y))?-1:1);
  const holder=await db.pool.connect(),writer=await db.pool.connect();
  await holder.query('BEGIN');await lockRequestKey(holder,scope(rows.at(-1)));
  await writer.query('BEGIN');
  try{
   await expect(lockProposalTransitions(writer,space,[root.id],true)).rejects.toMatchObject({code:'idempotency_in_progress'});
   // Earlier keys remain held in this externally owned transaction until rollback.
   await expect(withTransaction(db.pool,tx=>lockRequestKey(tx,scope(rows[0])))).rejects.toMatchObject({code:'idempotency_in_progress'});
   // No Proposal row was taken before the unavailable last key.
   await db.pool.query('SELECT id FROM proposals WHERE id=ANY($1::varchar[]) FOR UPDATE NOWAIT',[[root.id,a.id,b.id]]);
  }finally{await writer.query('ROLLBACK');writer.release();await holder.query('ROLLBACK');holder.release();}
  expect((await states([root.id,a.id,b.id])).every(row=>row.status==='pending')).toBe(true);
 });
 it('prevents new dependency edges during a cascade and refuses them after parent rejection',async()=>{
  const {root}=await cascade(),holder=await db.pool.connect();
  await holder.query('BEGIN');await lockProposalTransitions(holder,space,[root.id],true);
  const create=()=>withTransaction(db.pool,tx=>insertProposalRow(tx,{spaceId:space,projectId:project,proposalType:'project_brief_publish',title:'Late dependency',payload:{depends_on_proposal_id:root.id},rationale:'Fixture',createdByUserId:owner,visibility:'private'}));
  try{await expect(create()).rejects.toMatchObject({code:'idempotency_in_progress'});}
  finally{await holder.query('ROLLBACK');holder.release();}
  await root.service.reject(root.id,{spaceId:space,userId:owner});
  await expect(create()).rejects.toMatchObject({code:'operation_conflict'});
 });
 it('detects graph growth during key-set discovery rather than taking late keys',async()=>{
  const {root}=await cascade(),block=await db.pool.connect();
  await block.query('BEGIN');await block.query('LOCK TABLE operation_idempotency IN ACCESS EXCLUSIVE MODE');
  const transition=withTransaction(db.pool,tx=>lockProposalTransitions(tx,space,[root.id],true));
  const outcome=expect(transition).rejects.toMatchObject({code:'operation_conflict'});
  try{
   await waitForLockWaiter(db.pool);
   await insertProposalRow(db.pool,{spaceId:space,projectId:project,proposalType:'project_brief_publish',title:'Concurrent edge',payload:{depends_on_proposal_id:root.id},rationale:'Fixture',createdByUserId:owner,visibility:'private'});
  }finally{await block.query('COMMIT');block.release();}
  await outcome;
  expect((await link(root.id)).state).toBe('pending_approval');
 });

 it('does not use bare canonical acceptance or advance grants as a backdoor for a linked mapping',async()=>{
  const {id}=await pending(),plain=new PgProposalApplyService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}), createDefaultProposalApplierRegistry());
  await expect(plain.accept(id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_approval_mapping_unavailable'});
  await expect(plain.acceptAgentProposalIfGranted(id,{actionId:'project.propose_definition'})).rejects.toMatchObject({code:'operation_approval_mapping_unavailable'});
  expect((await link(id)).state).toBe('pending_approval');
  expect((await states([id]))[0].status).toBe('pending');
 });
 it('refuses external code-patch rollback when a descendant request is linked',async()=>{
  const root=await insertProposalRow(db.pool,{spaceId:space,projectId:project,proposalType:'code_patch',status:'accepted',title:'Historical patch',payload:{file_count:0},rationale:'Fixture',createdByUserId:owner,visibility:'private'});
  const child=await pending({dependency:root.id});
  await expect(new PgProposalApplyService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}), createDefaultProposalApplierRegistry()).rollback(root.id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_approval_mapping_unavailable'});
  expect((await states([root.id]))[0].status).toBe('accepted');expect((await link(child.id)).state).toBe('pending_approval');
 });
 it('refuses an unprepared outer owner with a linked descendant before taking keys',async()=>{
  const root=await insertProposalRow(db.pool,{spaceId:space,projectId:project,proposalType:'source_channel_activation',title:'Unlinked parent',payload:{source_channel_id:randomUUID()},rationale:'Fixture',createdByUserId:owner,visibility:'private'});
  const child=await pending({dependency:root.id});
  const holder=await db.pool.connect(),client=await db.pool.connect();
  await holder.query('BEGIN');await lockProposalTransitions(holder,space,[child.id],true);
  try{
   await client.query('BEGIN');
   const plain=new PgProposalApplyService(loadConfig({SERVER_DATABASE_URL:db.connectionUri}), createDefaultProposalApplierRegistry());
   await expect(plain.rejectInTransaction(client,root.id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'operation_approval_mapping_unavailable',retryable:false});
   await client.query('ROLLBACK');
   expect((await link(child.id)).state).toBe('pending_approval');expect((await states([root.id]))[0].status).toBe('pending');
  }finally{await client.query('ROLLBACK');client.release();await holder.query('ROLLBACK');holder.release();}
 });
 it('does not fabricate an atomic result for accepted-without-result requests',async()=>{
  const {id}=await pending();
  await db.pool.query("UPDATE proposals SET status='accepted' WHERE id=$1",[id]);
  await expect(withTransaction(db.pool,async tx=>(await lockProposalTransitions(tx,space,[id])).finish())).rejects.toMatchObject({code:'operation_approval_state_inconsistent'});
  expect((await link(id)).state).toBe('pending_approval');
 });
 it('coordinates expiry/retention cleanup with the same complete cascade key set',async()=>{
  const {root,a}=await cascade();
  await db.pool.query("UPDATE proposals SET expires_at=now()-interval '1 second' WHERE id=$1",[a.id]);
  const holder=await db.pool.connect();await holder.query('BEGIN');await lockProposalTransitions(holder,space,[root.id],true);
  try{
   await pruneOperationRequests(db.pool);
   expect((await link(a.id)).state).toBe('pending_approval');
   await expect(root.service.reject(root.id,{spaceId:space,userId:owner})).rejects.toMatchObject({code:'idempotency_in_progress'});
  }finally{await holder.query('ROLLBACK');holder.release();}
  await pruneOperationRequests(db.pool);expect((await link(a.id)).state).toBe('expired');
  await db.pool.query("UPDATE operation_idempotency SET terminal_at=now()-interval '8 days' WHERE proposal_id=$1",[a.id]);
  const retentionHolder=await db.pool.connect();await retentionHolder.query('BEGIN');
  await lockProposalTransitions(retentionHolder,space,[root.id],true);
  try{await pruneOperationRequests(db.pool);expect((await link(a.id)).state).toBe('expired');}
  finally{await retentionHolder.query('ROLLBACK');retentionHolder.release();}
  await pruneOperationRequests(db.pool);expect(await link(a.id)).toBeUndefined();
  await root.service.reject(root.id,{spaceId:space,userId:owner});
  expect((await link(root.id)).state).toBe('rejected');
 });
 it('serializes canonical accept/reject without a second apply or mismatched request',async()=>{
  const {id,service}=await pending();
  const outcomes=await Promise.allSettled([service.accept(id,{spaceId:space,userId:owner}),service.reject(id,{spaceId:space,userId:owner})]);
  expect(outcomes.some(r=>r.status==='fulfilled')).toBe(true);
  const status=(await states([id]))[0].status;
  expect((await link(id)).state).toBe(status==='accepted'?'succeeded':'rejected');
 });
 it.each([false,true])('Project definition replacement updates the linked request atomically (rollback=%s)',async fail=>{
  const agentId=randomUUID(),oldRun=randomUUID(),newRun=randomUUID();
  await seedRun(db.pool,{id:oldRun,space,owner,agent:agentId,version:randomUUID()});
  const old=await pending({agentId,runId:oldRun});
  const replace=()=>new ProjectDefinitionProposalService(db.pool).proposeDefinition({spaceId:space,userId:owner},project,{goal:'Replacement definition'},{agentId,runId:newRun});
  // The replacement Run is a real same-Agent record.
  const version=(await db.pool.query('SELECT agent_version_id FROM runs WHERE id=$1',[oldRun])).rows[0].agent_version_id;
  await seedRun(db.pool,{id:newRun,space,owner,agent:agentId,version,existingAgent:true});
  if(fail){
   await db.pool.query("CREATE FUNCTION reject_definition_replacement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.payload_json->>'goal'='Replacement definition' THEN RAISE EXCEPTION 'new definition rejected'; END IF; RETURN NEW; END $$");
   await db.pool.query('CREATE TRIGGER reject_definition_replacement BEFORE INSERT ON proposals FOR EACH ROW EXECUTE FUNCTION reject_definition_replacement()');
   try{await expect(replace()).rejects.toThrow('new definition rejected');expect((await states([old.id]))[0].status).toBe('pending');expect((await link(old.id)).state).toBe('pending_approval');}
   finally{await db.pool.query('DROP TRIGGER reject_definition_replacement ON proposals');await db.pool.query('DROP FUNCTION reject_definition_replacement()');}
  }else{
   const replacement=await replace();expect(replacement.proposal.id).not.toBe(old.id);
   expect((await states([old.id]))[0].status).toBe('superseded');expect((await link(old.id)).state).toBe('superseded');
   expect(replacement.proposal.payload_json).toMatchObject({goal:'Replacement definition'});
  }
 });
});


it.each(['terminal','payload'] as const)('refuses stale pending-request attachment after Proposal %s drift',async drift=>{
 const p=await insertProposalRow(db.pool,{spaceId:space,projectId:project,proposalType:'project_brief_publish',title:'Unlinked draft',
  payload:{goal:'Original'},rationale:'Fixture',createdByUserId:owner,visibility:'private'});
 const a=actor(),input={name:'Frozen'},targets={project_id:project},scope=requestScope(a,`project:${project}`,'fixture.stale-link',randomUUID());
 if(drift==='terminal')await db.pool.query("UPDATE proposals SET status='superseded' WHERE id=$1",[p.id]);
 await expect(withTransaction(db.pool,async tx=>{
  await lockRequestKey(tx,scope);
  await record(tx,scope,1,fingerprint(1,input,targets),'pending_approval',{status:'pending_approval',proposal_id:p.id},202,p.id,
   {actor:a,input,targets,payload:{goal:drift==='payload'?'Different':'Original'}});
 })).rejects.toMatchObject({code:drift==='terminal'?'operation_conflict':'operation_approval_state_inconsistent'});
 expect((await db.pool.query('SELECT id FROM operation_idempotency WHERE proposal_id=$1',[p.id])).rows).toHaveLength(0);
});
