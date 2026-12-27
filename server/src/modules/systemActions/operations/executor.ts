import { boundStatements, type StatementLimits } from "../../../db/boundStatements.js";
import { isDatabaseConnectionError } from "../../../db/postgresErrors.js";
import {assertPluginRoleAgentAdmitted,assertPluginRoleAgentAdmittedLocked} from '../../plugins/agentRoleAdmission.js';
import {assertDaemonWorkspaceActor} from '../../hosts/workspaceActor.js';
import {safeInputErrors} from '../inputErrors.js';
import {assertCurrentPerson,personalReceiptSpace} from './personAdmission.js';
import { OperationRegistrations, type OperationContribution } from './registrations.js';
import { resolveUserCreationActor } from './userContentCreation.js';
import {withOperationProposalDecisionOwner,prepareOperationRunTerminalOwner} from './proposalTransitions.js';
import {withPolicyAuditRecovery} from '../../policy/auditWriter.js';
import { getOperationAuditPool } from "../../../db/pool.js";
import { ContentAccessAuditService } from "../../contentAccess/audit.js";
import type { Pool, PoolClient } from '../../../db/pool.js';
import type { OperationActor, OperationResponse, OperationOutcome } from '@rainver/protocol';
import { OperationActorSchema, type PolicyCheckRequest } from '@rainver/protocol';
import type { ServerConfig } from '../../../config.js';
import { withTransaction } from '../../../db/tx.js';
import { observeOperationQuery, operationTransaction, roomSendTransaction, runOperationWork } from '../../../db/operationTransaction.js';
import { enforce } from '../../policy/service.js';
import { loadActionRegistry } from '../../policy/actionRegistry.js';
import { assertCurrentActor, assertOperationGrant } from './actor.js';
import { OperationError, OperationInputError, OperationBusinessError, OperationRefusal, OperationReleaseRefusal, OperationPreparationNeeded, hidden, policyDenied } from './errors.js';
import { reserve, record, reconcile, requestScope } from "./repository.js";
import { fingerprint } from "./requestIdentity.js";
import type { OperationRegistration } from './types.js';
import { classifyRegisteredError, executeRegistered, registeredPolicyRequest, resolveRegisteredInput } from './registrationSteps.js';
import { isTimedOperation, OperationTimingTracker, runWithAfterCommitTiming, type OperationTimingInput, type OperationTimingPhase } from './timing.js';

/**
 * Person-facing commands whose transaction holds Session, Room or Run rows
 * others wait for. Past a bound the whole transaction rolls back, receipt
 * included, and the answer is the retryable 503; the same key runs it again.
 * A stop waits longer for its Run row than a send: it matters more that it lands.
 */
const COMMAND_LIMITS: Readonly<Record<string, StatementLimits>> = {
  'room.message.send': { lockTimeoutMs: 1_000, statementTimeoutMs: 3_000, deadlineMs: 5_000 },
  'run.stop': { lockTimeoutMs: 5_000, statementTimeoutMs: 5_000, deadlineMs: 10_000 },
};

/** Stateless per invocation; each registration is built once and retains no caller. */
export class OperationExecutor {
  readonly registrations: OperationRegistrations;
  constructor(private readonly pool: Pool, private readonly config: ServerConfig, registrations: readonly OperationRegistration[], contributions: readonly OperationContribution[] = []) {
    this.registrations = new OperationRegistrations(registrations, contributions);
  }
  /** The pre-transaction admission every execution begins with: actor shape,
   * surface, current actor and grant, the operation's own input schema and its
   * transport-key rule. Reads only; nothing is reserved, audited or written. */
  private async admit(id: string, raw: unknown, actor: OperationActor, key?: string) {
    if (!OperationActorSchema.safeParse(actor).success) throw hidden();
    const item = this.registrations.get(id);
    if (!item) throw hidden();
    const d = item.definition;
    if (!d.allowed_actor_types.includes(actor.principal.kind) || !d.visibility.has(actor.surface === 'web' ? 'public_api' : actor.surface)) throw hidden();
    const personScoped=item.admission?.kind==='person';
    if(personScoped)await assertCurrentPerson(this.pool,actor);
    else if(item.admission?.kind==='daemon_workspace')await assertDaemonWorkspaceActor(this.pool,actor);
    else await assertCurrentActor(this.pool,actor);
    // A plugin's companion Agent acts only where its plugin's work is set up now (`plugins/agentRoleAdmission.ts`).
    await assertPluginRoleAgentAdmitted(this.pool, this.config, actor);
    await assertOperationGrant(this.pool, actor, id);
    const parsed = d.input_schema.safeParse(raw);
    if (!parsed.success) throw new OperationInputError(safeInputErrors(d,parsed.error));
    const command = d.execution!.kind === 'command';
    if (command && (!key || key.length > 256 || !/^[\x21-\x7e]+$/.test(key))) throw new OperationError('idempotency_key_required', 422);
    return {item, input: parsed.data as unknown, command};
  }
  /**
   * `execute`'s own admission, run alone by an entry before an owner step that
   * spends or has local effects outside the transaction (a route's `prepare` /
   * `around`). A request execute would refuse for its actor, input or key is
   * refused here with the same response, before anything is spent; `execute`
   * still repeats every check and authorizes under its locks.
   */
  async preflight(id: string, raw: unknown, actor: OperationActor, requestId: string, key?: string): Promise<{ok: true; input: unknown} | {ok: false; response: OperationResponse}> {
    try {
      return {ok: true, input: (await this.admit(id, raw, actor, key)).input};
    } catch (error) {
      const e = operationFailure(error, false);
      return {ok: false, response: {http_status: e.httpStatus, request_id: requestId, replayed: false, policy_decision_record_id: null, body: e.body(requestId)}};
    }
  }
  async execute(id: string, raw: unknown, actor: OperationActor, requestId: string, key?: string, version?: number, signal?: AbortSignal, timing?: OperationTimingInput): Promise<OperationResponse> {
    const tracker = timing && isTimedOperation(id) ? new OperationTimingTracker(id, timing) : undefined;
    const phase = <T>(name: OperationTimingPhase, fn: () => Promise<T>): Promise<T> =>
      tracker ? tracker.measurePhase(name, fn) : fn();
    const emitResult = (result: OperationResponse): OperationResponse => {
      tracker?.emit({
        httpStatus: result.http_status,
        replayed: result.replayed,
        outcome: 'status' in result.body ? result.body.status : 'error',
      });
      return result;
    };
    let decisionId: string | null = null;
    let failureAudit: PolicyCheckRequest | undefined;
    let notification: (() => Promise<void>) | undefined;
    let readyToCommit = false;
    let release: {data: unknown; facts: unknown; replayed: boolean} | undefined;
    const finish = (result: OperationResponse): OperationResponse => {
      readyToCommit = true;
      return result;
    };
    const response = (body: OperationOutcome, status = 200, replayed = false): OperationResponse => ({
      http_status: status,
      request_id: requestId,
      replayed,
      policy_decision_record_id: decisionId,
      body
    });
    try {
      const admitted = await phase('admit', () => this.admit(id, raw, actor, key));
      const {item, command} = admitted;
      const d = item.definition;
      const personScoped=item.admission?.kind==='person';
      const assertActor=(db:Parameters<typeof assertCurrentActor>[0],lock=false)=>personScoped?assertCurrentPerson(db,actor,lock):item.admission?.kind==='daemon_workspace'?assertDaemonWorkspaceActor(db,actor,lock):assertCurrentActor(db,actor,lock);
      let input = admitted.input;
      const requestActor = actor;
      const txTiming = tracker ? {
        onConnect: (ms: number) => tracker.recordConnect(ms),
        onBegin: (ms: number) => tracker.recordBegin(ms),
        onCommit: (ms: number, outcome: 'committed' | 'rolled_back') => tracker.recordCommit(ms, outcome),
        onTotal: (ms: number) => tracker.recordTxTotal(ms),
      } : undefined;
      let mayPrepare = !!item.prepare, prepared: unknown;
      const transact = async (client: PoolClient) => {
        if (!command) await client.query('SET TRANSACTION READ ONLY');
        const observeSql = tracker ? (sql: string, ms: number) => tracker.recordSql(sql, ms) : undefined;
        // Observe the branded port; keep the raw client as the transaction identity for guards and rollback.
        const tx = id === 'room.message.send' ? roomSendTransaction(client, observeSql) : operationTransaction(client, observeSql);
        const hostQuery = (sql: string) => observeOperationQuery(client, sql, undefined, observeSql);
        let terminalOwner:Awaited<ReturnType<typeof prepareOperationRunTerminalOwner>>|undefined;
        try {
          const placing = !!item.userContentCreation && requestActor.principal.kind === 'user';
          if (placing) actor = await resolveUserCreationActor(tx.db, input, requestActor,id);
          const storageSpace=personScoped?await personalReceiptSpace(tx.db,actor.principal.id):actor.space_id;
          const receiptActor={...actor,space_id:storageSpace};
          const resolved = await phase('resolve', () => resolveRegisteredInput(item, tx.db, input, actor, {requestId,idempotencyKey:key??null}));
          const scope = resolved.scope;
          input = resolved.input;
          const identity = command ? requestScope(receiptActor, scope.authority, id, key!) : null;
          const work = async () => {
          let previous = identity ? await phase('reserve', () => reserve(tx.db, identity)) : null;
          if (placing) {
            await assertCurrentActor(tx.db, requestActor, true);
            const current = await resolveUserCreationActor(tx.db, input, requestActor,id);
            if (current.space_id !== actor.space_id) throw new OperationError('operation_conflict', 409);
          }
          // A plugin's companion Agent again, under its Project, Room, plugin scope and binding locks, before
          // the person and Run pin: an unbind, disable or Room withdrawal since `admit` refuses this command.
          if(command&&actor.principal.kind==='agent')await runOperationWork(()=>assertPluginRoleAgentAdmittedLocked(tx.db,this.config,actor));
          if(item.lockBeforeActor&&actor.principal.kind==='agent')await runOperationWork(()=>item.lockBeforeActor!(tx.db,input,actor,scope));
          if(item.domainAuthorizationFirst){
            if(item.approval||placing||item.runTerminalOwner)throw new OperationError('operation_internal_error',500);
            await phase('actor', async () => {
              await assertActor(tx.db);
              await assertOperationGrant(tx.db,actor,id);
            });
            const body=previous?.result_json;
            if(body&&'data' in body){
              if(!d.output_schema.safeParse(body.data).success)throw new OperationError('operation_result_unavailable',410);
              await phase('authorize', () => runOperationWork(async()=>item.authorizeResult?.(tx.db,body.data,actor)));
            }else await phase('authorize', () => runOperationWork(()=>item.authorize(tx.db,input,actor,scope)));
          }
          await phase('actor', async () => {
            await assertActor(tx.db, command);
            if(personScoped && await personalReceiptSpace(tx.db,actor.principal.id)!==storageSpace)throw new OperationError('operation_conflict',409);
            await assertOperationGrant(tx.db, actor, id);
          });
          if(item.runTerminalOwner&&!previous){
            terminalOwner=await runOperationWork(()=>prepareOperationRunTerminalOwner(client,tx.db,actor.space_id,
              db=>item.runTerminalOwner!.discover(db,input,actor)));
          }
          if(!item.domainAuthorizationFirst)await phase('authorize', () => runOperationWork(()=>item.authorize(tx.db, input, actor, scope)));
          const policyRequest = registeredPolicyRequest(item, input, actor, scope, {space: storageSpace, metadata: {
            operation_request_id: requestId,
            ...(placing ? {request_space_id:requestActor.space_id} : {})
          }});
          if (command) failureAudit = policyRequest;
          const policy = await phase('policy', async () => enforce({
            ...this.config,
            auditTransaction: command ? tx.db : getOperationAuditPool(this.config.databaseUrl!)
          }, await loadActionRegistry(this.config), policyRequest));
          decisionId = policy.policy_decision_record_id ?? null;
          // A missing data-owner consent is requestable through authorization.request (ADR 0030).
          if (policy.decision?.decision === 'deny' && policy.decision.policy_rule_id === 'plugin_data_consent_required') throw new OperationError('operation_consent_required', 403);
          // `authorize` already established the target's visibility and the caller's write authority.
          if (policy.decision?.decision === 'deny') throw policyDenied(policy.decision);
          if (policy.status === 'error' || !decisionId) throw new OperationError('operation_audit_unavailable', 503, true);
          const hash = fingerprint(version ?? d.version, item.fingerprintInput ? await runOperationWork(async()=>item.fingerprintInput!(input)) : input, scope.targets);
          if (previous) {
            previous = await reconcile(tx.db, previous);
            if (previous.operation_version !== d.version) throw new OperationError('operation_version_unsupported', 409);
            if (previous.fingerprint !== hash) {
              const legacyHash = item.legacyFingerprintInput
                ? fingerprint(version ?? d.version, item.legacyFingerprintInput(input), scope.targets)
                : null;
              if (previous.fingerprint !== legacyHash) throw new OperationError('idempotency_key_reused', 422);
            }
            if (previous.state === 'pending_approval') return finish(response({
              status: 'pending_approval',
              proposal_id: previous.proposal_id!
            }, 202, true));
            if (['rejected', 'expired', 'superseded'].includes(previous.state)) return finish(response(new OperationError(`operation_approval_${previous.state}` as 'operation_approval_rejected', 409).body(requestId), 409, true));
            if (!previous.result_json) throw new OperationError('operation_result_unavailable', 410);
            const body = previous.result_json;
            if ('data' in body) {
              if (!d.output_schema.safeParse(body.data).success) throw new OperationError('operation_result_unavailable', 410);
              await runOperationWork(async()=>item.authorizeResult?.(tx.db, body.data, actor));
              if (item.releaseGate) release = {data: body.data, facts: (previous.frozen_json as {release?: unknown} | null)?.release ?? null, replayed: true};
            }
            if ('error' in body) body.error.request_id = requestId;
            return finish(response(body, previous.http_status!, true));
          }
          if (version !== undefined && version !== d.version) throw new OperationError('operation_version_unsupported', 409);
          if (policy.decision?.decision === 'require_approval' || item.approval?.mode === 'proposal_submission') {
            if (!identity || !item.approval || policy.decision?.decision === 'require_approval' && policy.decision.policy_rule_id !== item.approval.gate.policy_rule_id) throw new OperationError('operation_approval_mapping_unavailable', 503);
            const preconditions = await runOperationWork(()=>item.approval!.preconditions(tx.db, input, actor, 'propose'));
            const proposalId = await runOperationWork(()=>item.approval!.create(tx.db, input, actor));
            const proposal = (await tx.db.query<{
              proposal_type: string;
              payload_json: unknown;
            }>("SELECT proposal_type,payload_json FROM proposals WHERE id=$1 AND space_id=$2 AND status='pending'", [proposalId, actor.space_id])).rows[0];
            if (!proposal || proposal.proposal_type !== item.approval.proposalType) throw new OperationError('operation_approval_mapping_unavailable', 503);
            const body: OperationOutcome = {
              status: 'pending_approval',
              proposal_id: proposalId
            };
            await phase('record', () => record(tx.db, identity, d.version, hash, 'pending_approval', body, 202, proposalId, {
              actor,
              input,
              targets: scope.targets,
              preconditions,
              payload: proposal.payload_json,
              gate_rule: policy.decision?.policy_rule_id ?? null,
              mapping: {mode:item.approval!.mode, gate:item.approval!.gate, proposal_type:item.approval!.proposalType,requires_live_run:item.approval!.requiresLiveRun??false}
            }));
            return finish(response(body, 202));
          }
          if (command) await hostQuery('SAVEPOINT operation_work');
          try {
            const {output, data} = await phase('execute', () => executeRegistered(item, tx.db, input, actor, Object.freeze({requestId,idempotencyKey:key??null,...(signal?{signal}:{}),...(mayPrepare?{mayPrepare:true as const}:{}),...(prepared===undefined?{}:{prepared})})));
            const releaseFacts = item.releaseGate ? item.releaseFacts?.(output) ?? null : undefined;
            if (!command && item.readAudit) await withTransaction(getOperationAuditPool(this.config.databaseUrl!), audit => item.readAudit!({
              hostTransaction: audit,
              recordReads: (resourceType, resourceIds) => new ContentAccessAuditService(audit).recordReads({
                spaceId: actor.space_id,
                resourceType,
                resourceIds,
                viewerUserId: actor.on_behalf_of_user_id!,
                agentId: actor.agent_id,
                runId: actor.run_id,
                actionId: actor.principal.kind === 'agent' ? id : null,
                accessType: 'operation_query'
              })
            }, input, data, actor, output)).catch(() => {
              throw new OperationError('operation_audit_unavailable', 503, true);
            });
            const body: OperationOutcome = {
              status: 'succeeded',
              data: data
            };
            const successStatus=typeof item.successStatus==='function'?item.successStatus(data):item.successStatus??200;
            if (identity) await phase('record', () => record(tx.db, identity, d.version, hash, 'succeeded', body, successStatus, null, item.releaseGate ? {release: releaseFacts} : null));
            if (item.releaseGate) release = {data: data, facts: releaseFacts, replayed: false};
            await terminalOwner?.finish();
            if (command && item.afterCommit) notification = () => item.afterCommit!(data, actor);
            return finish(response(body, successStatus));
          } catch (caught) {
            // Domain adapters explicitly classify deterministic, safe failures. Unknown errors stay internal.
            const error = classifyRegisteredError(item, caught);
            if (identity && error instanceof OperationBusinessError) {
              await hostQuery('ROLLBACK TO SAVEPOINT operation_work');
              const body = error.body(requestId);
              await phase('record', () => record(tx.db, identity, d.version, hash, 'failed', body, error.httpStatus));
              return finish(response(body, error.httpStatus));
            }
            throw error;
          }
          };
          try { return item.proposalDecisionOwner && identity
            ? await withOperationProposalDecisionOwner(tx.db,actor.space_id,await item.proposalDecisionOwner.roots(tx.db,input,actor),identity,work,actor.on_behalf_of_user_id!,item.proposalDecisionOwner.bundle,roots=>item.proposalDecisionOwner!.prepare?.(tx.db,roots,actor,input)??Promise.resolve())
            : await work();
          } catch(error) {
            // Preparation runs before Proposal row locks and the work savepoint;
            // preserve explicitly classified refusals on first use and replay.
            throw classifyRegisteredError(item, error);
          }
        } finally {
          terminalOwner?.close();
          tx.close();
        }
      };
      // Apply limits on the host client before exposing the restricted operation port.
      const limits = COMMAND_LIMITS[id];
      const deadline = Date.now() + (limits?.deadlineMs ?? 0);
      const transaction = () => withTransaction(this.pool, client => limits
        ? boundStatements(client, limits, deadline,
          () => new OperationError('operation_temporarily_unavailable', 503, true), () => transact(client))
        : transact(client), txTiming);
      const attempt=()=>item.runTerminalOwner||item.policyAuditRecovery?withPolicyAuditRecovery(this.config.databaseUrl,transaction):transaction();
      const committed=await attempt().catch(async(error:unknown)=>{
        if(!(error instanceof OperationPreparationNeeded)||!mayPrepare)throw error;
        // Admitted, and rolled back with its audit and reservation. The next pass repeats every check from the start.
        prepared = await item.prepare!(input,actor);
        mayPrepare=false;
        actor=requestActor;input=admitted.input;
        decisionId=null;failureAudit=undefined;notification=undefined;release=undefined;readyToCommit=false;
        return attempt();
      });
      if (release) {
        // Nothing leaves the server before its release gate commits; a command's committed
        // receipt stays and a retry with the same key is released through this same gate.
        const pending = release;
        let unadmitted: OperationRefusal | undefined;
        try {
          await withTransaction(getOperationAuditPool(this.config.databaseUrl!), async audit => {
            // A plugin's companion Agent is admitted again under its Project, Room and plugin locks, so a Room
            // removal or audience freeze committed since the query or command ran withholds the result.
            if (actor.principal.kind === 'agent') {
              await assertPluginRoleAgentAdmittedLocked(audit, this.config, actor, 'release').catch(error => {
                if (error instanceof OperationRefusal) unadmitted = error;
                throw error;
              });
            }
            await item.releaseGate!(audit, {input, data: pending.data, facts: pending.facts, actor, replayed: pending.replayed});
          });
        } catch (error) {
          if (unadmitted) return emitResult(response(unadmitted.body(requestId), unadmitted.httpStatus));
          // The gate named why it withheld the result (its transaction rolled back): answer with that refusal.
          if (error instanceof OperationReleaseRefusal) return emitResult(response(error.refusal.body(requestId), error.refusal.httpStatus));
          return emitResult(response(new OperationError('operation_audit_unavailable', 503, true).body(requestId), 503));
        }
      }
      try {
        if (notification) {
          await phase('after_commit', () => runWithAfterCommitTiming(tracker, notification!));
        }
      } catch {/* Notifications are rebuildable; never turn committed business work into failure. */}
      return emitResult(committed);
    } catch (error) {
      const e = operationFailure(error, readyToCommit);
      if (failureAudit) {
        // Only append failure audit after resolving COMMIT uncertainty. A committed admission audit is never duplicated.
        try {
          const committed = decisionId ? (await this.pool.query('SELECT id FROM policy_decision_records WHERE id=$1', [decisionId])).rows.length > 0 : false;
          if (!committed) {
            const audit = await enforce({...this.config, auditTransaction: getOperationAuditPool(this.config.databaseUrl!), auditRecordId: decisionId ?? undefined}, await loadActionRegistry(this.config), {
              ...failureAudit,
              metadata_json: {
                ...failureAudit.metadata_json,
                operation_outcome: 'failed',
                error_code: e.code
              }
            });
            decisionId = audit.policy_decision_record_id ?? null;
          }
        } catch {/* A failed audit never releases business output or grants admission. */}
      }
      return emitResult(response(e.body(requestId), e.httpStatus));
    }
  }
}

/** One mapping from a thrown failure to its safe operation error. */
function operationFailure(error: unknown, readyToCommit: boolean): OperationError {
  const code = (error as {code?: string})?.code;
  const transient = readyToCommit || !!code && (/^(08|ECONN|ETIMEDOUT)/.test(code) || ['40001', '40P01', '55P03', '57P01'].includes(code)) || isDatabaseConnectionError(error);
  return error instanceof OperationError ? error : [403, 404].includes((error as {statusCode?: number})?.statusCode ?? 0) ? hidden() : new OperationError(transient ? 'operation_temporarily_unavailable' : 'operation_internal_error', transient ? 503 : 500, transient);
}
