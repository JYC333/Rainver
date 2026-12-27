import { excerptHead } from "../../../text.js";
import {SourceDispatchBusyError,withSourceClaim} from '../sourceDispatchExecution.js';
import {BoundSourceRuleChangedError, ScheduledSourceRuleChangedError, SourceProcessingInputError} from './commandErrors.js';
/** A frozen one-off post-processing request (see admitOneOff). */
export interface SourceOneOffIntent {source_item_ids:string[];evidence_ids:string[];source_channel_id:string;agent_id:string;project_id:string|null;actions_json:Record<string,unknown>;input_config_json:Record<string,unknown>|null;trigger_config_json:Record<string,unknown>|null;summary_goal:string|null}
import { assertMonitoringProcessingContract, monitoringChannel, consumeMonitoringBudget } from "../../projects/monitoringControl.js";
import type { ServerConfig } from "../../../config.js";
import type { CredentialSpendBasis } from "../../policy/credentialSpend.js";
import { loadViewerSpaceRole } from "../../retrieval/sourcePolicy.js";
import { getDbPool, type Pool } from "../../../db/pool.js";
import { tryWithDedicatedSessionAdvisoryLock } from "../../../db/advisoryLock.js";
import { JobDeferredError } from "../../jobs/handlerRegistry.js";
import { tryWithJobAdvisoryLock } from "../../jobs/jobLock.js";
import {
  PROCESSING_RULE_OUTPUTS,
  type RetrievalObjectType,
  type RetrievalSearchResult,
  type SourceProcessingRequested,
} from "@rainver/protocol";
import { createHash } from "node:crypto";
import { admitSourceWorkRun, ensureSourceWorkUse, requestSourceWork, sourceWorkAuthority, sourceWorkManager, type SourceWorkAuthority } from "../../projectResources/sourceWork.js";
import { checkGrantedRun, recordGrantedRunStarted, reserveGrantedRun } from "../../projectResources/grantAuthority.js";
import { PgAgentRepository } from "../../agents/repository.js";
import { ensureCurrentPdfText, PdfTextUnavailable } from "../pdfText.js";
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { PgRunRepository, type RunRecord } from "../../runs/repository.js";
import { RunMaterializationService } from "../../runs/materializationService.js";
import { RunOrchestrationService } from "../../runs/orchestrationService.js";
import { runOutputResult } from "../../runs/orchestrationResults.js";
import { sharedCliProcessRegistry } from "../../runs/processRegistry.js";
import { createManagedExecutionPolicy } from "../../policy/managedExecutionPolicy.js";
import { PgCodePatchCollector } from "../../projectFolders/codePatch.js";
import { PgRunSandboxManager } from "../../projectFolders/sandbox.js";
import { PgVerificationEngine } from "../../runs/verification/index.js";
import {
  HttpError,
  objectValue,
  optionalString,
  requiredString,
  type Queryable,
  type SpaceUserIdentity,
  withQueryableTransaction,
  bestEffortStep,
} from "../../routeUtils/common.js";
import { normalizeThreadScope, checkPinnedThreadDrift } from "../../projectResearch/threadScope.js";
import {
  enforceSourceDerivedImportTarget,
  normalizeSourceConnectionReadGovernance,
} from "../sourceConsent.js";
import { knowledgeRetrievalRegistry } from "../../knowledge/retrievalAdapter.js";
import { memoryRetrievalRegistry } from "../../memory/retrievalAdapter.js";
import { projectRetrievalRegistry } from "../../projects/retrievalAdapter.js";
import { RetrievalSearchService, type RetrievalRegistry } from "../../retrieval/index.js";
import { ProviderQueryEmbedder } from "../../retrieval/embedding/queryEmbedder.js";
import { ProviderReranker } from "../../retrieval/rerankProvider/providerReranker.js";
import { readSpaceRetrievalSettings } from "../../retrieval/settings.js";
import { resolveProviderCommandStore } from "../../providers/commands/store.js";
import { contentRowDecision } from "../../access/contentRowAccess.js";
import { assertSourcePromptEgressAllowed, resolveAgentPromptEgressDestination } from "../sourcePromptEgress.js";
import { lineagesRelease } from "../../retrieval/lineageRelease.js";
import { citedSourceLineages, retrievalLineageRef } from "../../retrieval/objectLineageRead.js";
import { publicSummaryCitations } from "../../retrieval/briefCitations.js";
import { assertSourceConnectionManageable, assertSourceConnectionReadable } from "../sourceConnectionAccess.js";
import { assertProjectReadable, assertProjectWriter, canWriteProject, lockActiveProjectForMutation, writableProjectIds } from "../../projects/access.js";
import { canReadAgent } from "../../agents/agentAccess.js";
import { sourceItemFullContentReadClause } from "../sourceItemAccess.js";
import { itemColumnsForAlias, type EvidenceRow, type SourceItemRow, type SourceConnectionRow } from "../sourceRepositoryRows.js";
import { sourceRetrievalRegistry } from "../retrievalAdapter.js";
import { contentReadSql } from "../../access/contentAccessSql.js";
import {
  PgSourcePostProcessingRepository,
  SOURCE_POST_PROCESSING_EVENT_JOB_TYPE,
  cursorWatermark,
  isRelevanceScreeningEnabled,
  normalizeActions,
  normalizeDecisionReviewStatus,
  normalizeInputConfig,
  normalizeItemRelevance,
  normalizeRuleStatus,
  normalizeTriggerConfig,
  normalizeTriggerType,
  timestampString,
  sourceProcessingRuleFingerprint,
  sourceRuleExecutionFingerprint,
  isAutoResearchRuleName,
  type SourcePostProcessingActions,
  type SourcePostProcessingBacklogOut,
  type SourcePostProcessingBriefingDaySummaryOut,
  type SourcePostProcessingBriefingDetailOut,
  type SourcePostProcessingInputBatch,
  type SourcePostProcessingInputConfig,
  type SourcePostProcessingItemDecision,
  type SourcePostProcessingItemDecisionOut,
  type SourcePostProcessingRelevanceProfile,
  type SourcePostProcessingRetrievalDomain,
  type SourcePostProcessingRuleOut,
  type SourcePostProcessingRuleRow,
  type SourcePostProcessingRunOut,
  type SourcePostProcessingTriggerConfig,
  type SourcePostProcessingTriggerType,
} from "./repository.js";
import { ProjectResearchAreaService } from "../../projectResearch/areaService.js";
import { resolveProjectResearchEvidenceCardPrompt } from "../../projectResearch/promptRegistry.js";
import {
  buildRetrievalContextQuery,
  renderInstruction,
  type SourcePostProcessingProjectSummaryBinding,
  type SourcePostProcessingRetrievalContextRef,
  type SourcePostProcessingRetrievalContextSnapshot,
} from "./instruction.js";
import {
  parsePostProcessingResult,
  resultSummary,
  type ParsedPostProcessingResult,
} from "./resultParser.js";
import { joinText, stringList } from "./textUtils.js";
import { SOURCE_POST_PROCESSING_LIMITS } from "./config.js";
import { resolveModelWindow } from "../../usage/modelCatalog.js";
import { SOURCE_POST_PROCESSING_OUTPUT_CONTRACT } from "../../projectResearch/outputSchemas.js";

export type SourceManagedAgentWriter=Pick<PgAgentRepository,'createInTransaction'|'publishSystemManagedPromptInTransaction'>;

interface RetrievalContextDomainConfig {
  registry: RetrievalRegistry;
  objectTypes?: RetrievalObjectType[];
  surface: string;
}

interface CandidatePrefilterResult {
  promptBatch: SourcePostProcessingInputBatch;
  syntheticDecisions: SourcePostProcessingItemDecision[];
  metadata: Record<string, unknown> | null;
}

/**
 * Floor for the prompt budget, used when the rule's model is not in the model
 * registry. The budget itself is derived from the model's context window — see
 * `promptBudgetCharsFor`.
 */
const SOURCE_POST_PROCESSING_PROMPT_BUDGET_FLOOR_CHARS = 48_000;
/**
 * The context planner counts a token as one UTF-8 byte, and one character can
 * be three bytes, so a character budget of a third of the token budget cannot
 * overflow the window even on CJK-heavy material.
 */
const SOURCE_POST_PROCESSING_PROMPT_BYTES_PER_CHAR = 3;
const SOURCE_POST_PROCESSING_PROMPT_FIXED_RESERVE_CHARS = 12_000;
const SOURCE_POST_PROCESSING_EXTRACTED_TEXT_SNIPPET_RESERVE_CHARS = 2_400;

/**
 * Only the cursor window moves between runs. A time window (`local_day`,
 * `last_24h`) hands every run the same batch, so draining one would repeat
 * that batch until the batch limit.
 */
/**
 * One claim per rule, held as a PostgreSQL session advisory lock on its own
 * connection for the whole run, so a manual run, a scheduled fire, and a
 * source-event drain never read the same cursor window twice, and a crashed
 * process releases its claim with its connection.
 */
function ruleClaimKey(spaceId: string, ruleId: string): string {
  return `source_post_processing_rule:${spaceId}:${ruleId}`;
}

function windowMovesWithCursor(rule: SourcePostProcessingRuleRow): boolean {
  return normalizeInputConfig(rule.input_config_json).window === "new_since_last_success";
}

/**
 * Each publication's binding: its version and the whole Source lineage of
 * the citations that very row records (`citedSourceLineages`), or `null` when
 * that lineage cannot be verified, so the summary is withheld.
 */
async function summaryBindings(
  db: Queryable,
  spaceId: string,
  rows: readonly {
    project_id: string; publication_id: string | null; source_draft_version: number | null;
    published_at: string | null; source_refs_json: unknown;
  }[],
): Promise<(SourcePostProcessingProjectSummaryBinding | null)[]> {
  const lineages = await citedSourceLineages(db, spaceId, rows.map((row) => row.source_refs_json));
  return rows.map((row, index) => {
    const lineage = lineages[index];
    if (!lineage) return null;
    return {
      project_id: row.project_id,
      publication_id: row.publication_id,
      source_draft_version: row.source_draft_version,
      published_at: row.published_at,
      source_connection_ids: lineage.connections,
      source_note_ids: lineage.notes,
      cited_refs: (publicSummaryCitations(row.source_refs_json) ?? []).map((citation) => citation.ref),
    };
  });
}

function assertBriefingDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HttpError(422, "date must be an ISO calendar date (YYYY-MM-DD)");
  }
}

function unavailablePdfNote(unavailable: ReadonlyMap<string, string>): string {
  return `${unavailable.size} saved PDF(s) had no usable text (${[...new Set(unavailable.values())].join("; ")}); the files are kept.`;
}

export class SourcePostProcessingService {
  constructor(
    private readonly db: Queryable,
    private readonly config: ServerConfig,
    private readonly commandAgents?: SourceManagedAgentWriter,
  ) {}

  async listRules(identity: SpaceUserIdentity, connectionId: string) {
    const connection = await this.requireReadableConnection(identity, connectionId);
    const { spaceId, userId } = identity;
    const rules = await new PgSourcePostProcessingRepository(this.db).listRules(spaceId, connectionId, userId);
    if (!rules.length) return [];
    const statusOnly = (rule: SourcePostProcessingRuleOut) => ({
      ...rule, trigger_config_json: null, input_config_json: null, actions_json: null, cursor_json: null,
    });
    const projectIds = [connection.project_id, ...rules.map(rule => rule.project_id)].filter((id): id is string => id !== null);
    try {
      await assertSourceConnectionManageable(this.db, identity, connection.id);
    } catch (error) {
      if (!(error instanceof HttpError && (error.statusCode === 403 || error.statusCode === 404))) throw error;
      // Not its manager (ADR 0039 §1–2): the Source's own Project's rules are the Project's work, in full for a writer of
      // it who may manage them now (within the owner's offer for their actions) and for the person each runs as; the
      // rest by status only (a reader of a shared Source sees which rules run on it, never their settings).
      const writable = await writableProjectIds(this.db, spaceId, userId, projectIds);
      const manages = await sourceWorkManager(this.db, identity, connectionId, "processing_rule");
      const out: Array<SourcePostProcessingRuleOut | ReturnType<typeof statusOnly>> = [];
      for (const rule of rules) {
        const own = rule.responsible_user_id === userId || rule.created_by_user_id === userId;
        const projectRule = !!rule.project_id && rule.project_id === connection.project_id && writable.has(rule.project_id);
        out.push(projectRule && (own || await manages(ruleOutputs(normalizeActions(rule.actions_json)))) ? rule : statusOnly(rule));
      }
      return out;
    }
    const writable = await writableProjectIds(this.db, spaceId, userId, projectIds);
    return rules.map(rule =>
      (!connection.project_id || writable.has(connection.project_id)) && (!rule.project_id || writable.has(rule.project_id))
        ? rule : statusOnly(rule),
    );
  }

  /**
   * A rule on the channel. Its Source's manager writes it as before; a Project writer who is not one writes a rule for
   * the Source's own Project within its owner's offer for processing rules (ADR 0039 §2: the actions it takes are the
   * offer's outputs, and it takes one of its tasks), and runs it as themselves under that offer. Outside the offer
   * nothing is created: the owner is asked (`requested`), and their approval creates exactly this rule as this person's.
   * `sourceAuthorized`: the caller already authorized this person's use of the Source (a monitoring's own relevance rule).
   */
  async createRule(
    identity: SpaceUserIdentity,
    connectionId: string,
    body: Record<string, unknown>,
    options: { sourceAuthorized?: boolean; approvedResourceRequestId?: string | null; runId?: string | null; agentId?: string | null } = {},
  ): Promise<SourcePostProcessingRuleOut | SourceProcessingRequested> {
    const triggerType = normalizeTriggerType(body.trigger_type);
    const triggerConfig = normalizeTriggerConfig(body.trigger_config_json, triggerType, null);
    const inputConfig = normalizeInputConfig(body.input_config_json);
    const actions = normalizeActions(body.actions_json);
    const projectId = optionalString(body.project_id);
    const { connection, authority } = options.sourceAuthorized
      ? { connection: await this.requireReadableConnection(identity, connectionId), authority: null }
      : await this.requireRuleAuthority(identity, connectionId, { ruleId: null, projectId, actions, approvedRequestId: options.approvedResourceRequestId ?? null });
    this.assertActions(actions);
    await this.enforceSourceTargets(connection, actions);
    const agentId = await this.resolveAgentId(identity, optionalString(body.agent_id));
    if (projectId) {
      await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
      await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    }
    this.validateInputContextBinding(projectId, inputConfig, actions);
    if (authority?.basis === "outside") {
      const requestId = await requestSourceWork(this.db, authority, {
        spaceId: identity.spaceId, requesterUserId: identity.userId, purpose: "processing_rule",
        operation: { kind: "source_processing_rule.create", rule: body, source_channel_id: connectionId },
        runId: options.runId ?? null, agentId: options.agentId ?? null,
        key: `rule:${connectionId}:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`,
      });
      return {
        state: "requested", request_id: requestId, exceeded: authority.exceeded, source_channel_id: connectionId,
        explanation: "No rule was created: this Source is another member's and their offer to this Project does not cover this rule. The request went to them; once they approve it, the rule is created as yours. Declined or unanswered within 7 days, nothing happens.",
      };
    }
    const name = optionalString(body.name) ?? defaultRuleName(triggerType, actions);
    return withQueryableTransaction(this.db, async (tx) => {
      const rule = await new PgSourcePostProcessingRepository(tx).createRule({
        spaceId: identity.spaceId,
        sourceChannelId: connectionId,
        agentId,
        projectId,
        name,
        triggerType,
        triggerConfig,
        inputConfig,
        actions,
        createdByUserId: identity.userId,
      });
      // Under the offer's lock its scope and task cap are read again; refused, the rule is not created.
      if (authority) await ensureSourceWorkUse(tx, authority, { spaceId: identity.spaceId, purpose: "processing_rule", subjectId: rule.id, responsibleUserId: identity.userId, outputs: ruleOutputs(actions) });
      return rule;
    });
  }

  /**
   * Changes, pauses or resumes a rule (see the notes inside on who may, and who it then runs for). Beyond the offer of
   * its Source's owner a change or resume is not applied: the owner is asked, frozen at the rule's configuration now
   * (`requested`), and their approval applies exactly it once (`approvedResourceRequestId`, refused when the rule no
   * longer matches `expectedConfigSha256`).
   */
  async updateRule(
    identity: SpaceUserIdentity,
    connectionId: string,
    ruleId: string,
    body: Record<string, unknown>,
    options: { approvedResourceRequestId?: string | null; expectedConfigSha256?: string; runId?: string | null; agentId?: string | null } = {},
  ): Promise<SourcePostProcessingRuleOut | SourceProcessingRequested> {
    if(Object.hasOwn(body,'name')&&(typeof body.name!=='string'||!body.name.trim()))throw new SourceProcessingInputError(422,'Rule name is required');
    const projectId = Object.hasOwn(body, "project_id") ? optionalString(body.project_id) : undefined;
    const repo = new PgSourcePostProcessingRepository(this.db);
    const existing = await repo.getRule(identity.spaceId, ruleId);
    if (!existing || existing.source_channel_id !== connectionId) {
      throw new HttpError(404, "Post-processing rule not found");
    }
    if (options.expectedConfigSha256 && sourceProcessingRuleFingerprint(existing) !== options.expectedConfigSha256)
      throw new HttpError(409, "This rule changed since the change was asked for; nothing was applied.", { code: "source_rule_changed" });
    if (existing.project_id) {
      await assertProjectWriter(this.db, identity.spaceId, existing.project_id, identity.userId);
      await assertProjectReadable(this.db, identity.spaceId, existing.project_id, identity.userId);
    }
    const triggerType = Object.hasOwn(body, "trigger_type")
      ? normalizeTriggerType(body.trigger_type)
      : existing.trigger_type;
    const triggerConfig = Object.hasOwn(body, "trigger_config_json")
      ? normalizeTriggerConfig(body.trigger_config_json, triggerType,
        existing.trigger_type === triggerType ? existing.trigger_config_json as unknown as Record<string, unknown> : null)
      : undefined;
    const inputConfig = Object.hasOwn(body, "input_config_json")
      ? normalizeInputConfig(body.input_config_json)
      : undefined;
    const actions = Object.hasOwn(body, "actions_json")
      ? normalizeActions(body.actions_json)
      : undefined;
    // ADR 0039 §1: a Project's rule is managed by its writers. A pause (or archiving) alone hands nothing over: any writer
    // of its Project who reads the Source may stop it. Any other change, or turning it back on, makes the person doing it
    // responsible — its unattended runs are theirs from then on — so they must manage the Source or be within its
    // owner's offer for processing rules for exactly the actions it will take (`ensureSourceWorkUse` records them).
    // Nobody's change runs on the previous person's offer use or approval.
    const keys = Object.keys(body);
    const stopsOnly = keys.length > 0 && keys.every((key) => key === "status") && ["paused", "archived"].includes(String(body.status));
    const nextActions = actions ?? normalizeActions(existing.actions_json);
    const nextProjectId = projectId === undefined ? existing.project_id : projectId;
    let connection: SourceConnectionRow;
    let authority: SourceWorkAuthority | null = null;
    if (stopsOnly && existing.project_id) {
      connection = await this.requireReadableConnection(identity, connectionId);
    } else {
      ({ connection, authority } = await this.requireRuleAuthority(identity, connectionId, { ruleId, projectId: nextProjectId, actions: nextActions, approvedRequestId: options.approvedResourceRequestId ?? null }));
    }
    if (authority?.basis === "outside") {
      // Only a change of the Project's own rule is the owner's to approve (`requireRuleAuthority` refused anything else).
      if (actions) this.assertActions(actions);
      // An Agent named with it must be the requester's to use before the owner is asked (rechecked at approval); null is
      // the system Source processing Agent, resolved then.
      const namedAgent = Object.hasOwn(body, "agent_id") ? optionalString(body.agent_id) : null;
      if (namedAgent) await this.assertAgentUsable(identity, namedAgent);
      const requestId = await requestSourceWork(this.db, authority, {
        spaceId: identity.spaceId, requesterUserId: identity.userId, purpose: "processing_rule",
        operation: { kind: "source_processing_rule.update", rule_id: ruleId, expected_config_sha256: sourceProcessingRuleFingerprint(existing), changes: body, source_channel_id: connectionId },
        runId: options.runId ?? null, agentId: options.agentId ?? null,
        key: `rule-update:${ruleId}:${sourceProcessingRuleFingerprint(existing)}:${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`.slice(0, 255),
      });
      return {
        state: "requested", request_id: requestId, exceeded: authority.exceeded, source_channel_id: connectionId,
        explanation: "Nothing was changed: this Source is another member's and their offer to this Project does not cover this change (the rule would then run for you). The request went to them; once they approve it, exactly this change is applied to the rule as it is now, and it runs for you. Declined, unanswered within 7 days, or the rule changed meanwhile, nothing happens.",
      };
    }
    if (actions) {
      this.assertActions(actions);
      await this.enforceSourceTargets(connection, actions);
    }
    const agentId = Object.hasOwn(body, "agent_id")
      ? await this.resolveAgentId(identity, optionalString(body.agent_id))
      : undefined;
    if (projectId && projectId !== existing.project_id) {
      await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
      await assertProjectReadable(this.db, identity.spaceId, projectId, identity.userId);
    }
    this.validateInputContextBinding(nextProjectId, inputConfig ?? normalizeInputConfig(existing.input_config_json), nextActions);
    // A new Agent of the person taking it over is theirs to use; the previous person's stays theirs.
    if (authority && !stopsOnly && agentId === undefined && existing.responsible_user_id !== identity.userId) await this.assertAgentUsable(identity, existing.agent_id);
    return withQueryableTransaction(this.db, async (tx) => {
      if (options.expectedConfigSha256) {
        // The approved change applies only to the rule exactly as it was asked about, read again under its lock.
        const locked = (await tx.query<SourcePostProcessingRuleRow>(`SELECT * FROM source_post_processing_rules WHERE space_id=$1 AND id=$2 FOR UPDATE`, [identity.spaceId, ruleId])).rows[0];
        if (!locked || sourceProcessingRuleFingerprint(locked) !== options.expectedConfigSha256)
          throw new HttpError(409, "This rule changed since the change was asked for; nothing was applied.", { code: "source_rule_changed" });
      }
      // Under the offer's lock its scope is read again for this person and these actions; refused, nothing changes.
      if (authority && !stopsOnly) await ensureSourceWorkUse(tx, authority, { spaceId: identity.spaceId, purpose: "processing_rule", subjectId: ruleId, responsibleUserId: identity.userId, outputs: ruleOutputs(nextActions) });
      return new PgSourcePostProcessingRepository(tx).updateRule(identity.spaceId, ruleId, {
        name: Object.hasOwn(body, "name") ? requiredString(body.name, "name") : undefined,
        agentId,
        projectId,
        status: Object.hasOwn(body, "status") ? normalizeRuleStatus(body.status) : undefined,
        triggerType: Object.hasOwn(body, "trigger_type") ? triggerType : undefined,
        triggerConfig,
        inputConfig,
        actions,
        responsibleUserId: authority && !stopsOnly ? identity.userId : undefined,
      });
    });
  }

  async runRuleNow(
    identity: SpaceUserIdentity,
    connectionId: string,
    ruleId: string,
    expectedConfigFingerprint?:string,
  ): Promise<SourcePostProcessingRunOut> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const rule = await repo.getRule(identity.spaceId, ruleId);
    if (!rule || rule.source_channel_id !== connectionId) {
      throw new HttpError(404, "Post-processing rule not found");
    }
    await this.requireRuleRun(identity, connectionId, rule);
    if(rule.project_id)await assertProjectWriter(this.db,identity.spaceId,rule.project_id,identity.userId);
    await this.assertAgentUsable(identity,rule.agent_id);
    return this.claimForManualRun(identity.spaceId, ruleId, async () => {
      // Re-read under the claim: a run that just finished moved the cursor.
      const current = await repo.getRule(identity.spaceId, ruleId);
      if (!current || current.source_channel_id !== connectionId) throw new HttpError(404, "Post-processing rule not found");
      if(expectedConfigFingerprint&&sourceProcessingRuleFingerprint(current)!==expectedConfigFingerprint)throw new Error('Source processing rule changed after dispatch');
      return this.executeRule(current, {
        triggerType: "manual",
        actorUserId: identity.userId,
        force: true,
      });
    });
  }

  async runDeepAnalysisForItems(input: {
    spaceId: string;
    ruleId: string;
    itemIds: string[];
    actorUserId: string | null;
    sourceRunId: string | null;
    followup?: { channelId: string; fingerprint: string | null; queuedTrigger?: unknown };
    dispatch?: { channelId: string; fingerprint: string; executionFingerprint: string };
    /**
     * The trigger of the run that asked for this analysis: `manual` when a
     * person asked, otherwise the rule's own trigger, so an automatic
     * follow-up is decided as the unattended work it is.
     */
    triggerType?: SourcePostProcessingTriggerType;
  }): Promise<SourcePostProcessingRunOut | null> {
    if (input.itemIds.length === 0) return null;
    const repo = new PgSourcePostProcessingRepository(this.db);
    const rule = await repo.getRule(input.spaceId, input.ruleId);
    if (!rule || rule.status !== "active") return null;
    let boundRule: { projectId: string | null; fingerprint: string } | undefined;
    let triggerType = input.triggerType;
    let actorUserId = input.actorUserId;
    if (input.followup) {
      const parent = input.sourceRunId ? await repo.getDeepAnalysisParent(input.spaceId, input.sourceRunId) : null;
      if (!parent || parent.rule_id !== rule.id || parent.source_channel_id !== input.followup.channelId
        || parent.source_channel_id !== rule.source_channel_id || parent.project_id !== rule.project_id) return null;
      if ((input.followup.queuedTrigger != null && parent.trigger_type !== input.followup.queuedTrigger)
        || (actorUserId !== null && actorUserId !== parent.triggered_by_user_id)) return null;
      triggerType = parent.trigger_type;
      actorUserId = parent.triggered_by_user_id;
      const fingerprint = sourceRuleExecutionFingerprint(rule);
      if (input.followup.fingerprint !== null && input.followup.fingerprint !== fingerprint) return null;
      boundRule = { projectId: parent.project_id, fingerprint };
    }
    if (input.dispatch) {
      const executionFingerprint = sourceRuleExecutionFingerprint(rule);
      if (rule.source_channel_id !== input.dispatch.channelId || sourceProcessingRuleFingerprint(rule) !== input.dispatch.fingerprint
        || executionFingerprint !== input.dispatch.executionFingerprint) return null;
      boundRule = { projectId: rule.project_id, fingerprint: executionFingerprint };
    }
    if (!triggerType || (triggerType === "manual" && !actorUserId)) return null;
    // An automatic follow-up (not a person's request) is the rule's own unattended work: the work decision, read now and
    // before any batch is collected, so a Project archived, a pause or a lost basis since its parent run starts nothing.
    if (triggerType !== "manual") {
      const { workCapabilityRefusal } = await import("../../access/workSubjects.js");
      if (await workCapabilityRefusal(this.db, "source_processing_rule", rule.space_id, rule.id, "execute")) return null;
    }
    const viewerUserId = actorUserId ?? rule.responsible_user_id;
    const baseInputConfig = normalizeInputConfig(rule.input_config_json);
    if (!baseInputConfig.deep_analysis.enabled) return null;
    this.validateInputContextBinding(rule.project_id, baseInputConfig, normalizeActions(rule.actions_json));
    const connection = await this.requireConnection(rule.space_id, rule.source_channel_id);
    const deepInputConfig = deepAnalysisInputConfig(baseInputConfig, input.sourceRunId);
    const itemIds = input.itemIds.slice(0, deepInputConfig.deep_analysis.max_candidates_per_run);
    const batch = await repo.collectInputBatch({
      spaceId: rule.space_id,
      sourceChannelId: rule.source_channel_id,
      inputConfig: deepInputConfig,
      cursor: null,
      viewerUserId,
      explicitItemIds: itemIds,
    });
    if (batch.items.length === 0) return null;
    const baseActions = normalizeActions(rule.actions_json);
    const deepActions: SourcePostProcessingActions = {
      batch_digest: baseInputConfig.deep_analysis.output === "deep_report",
      per_item_summary: baseInputConfig.deep_analysis.output === "per_item_deep_summary",
      extract_evidence: baseActions.extract_evidence,
      create_proposals: baseActions.create_proposals,
      mark_items: false,
    };
    return this.executeBatch({
      rule,
      sourceChannelId: rule.source_channel_id,
      connection,
      agentId: rule.agent_id,
      projectId: rule.project_id,
      triggerType,
      actorUserId: viewerUserId,
      actions: deepActions,
      inputConfig: deepInputConfig,
      triggerConfig: normalizeTriggerConfig(rule.trigger_config_json, triggerType),
      batch,
      summaryGoal: deepInputConfig.summary_goal ?? baseInputConfig.summary_goal ?? null,
      expectedBoundProjectId: boundRule?.projectId,
      expectedRuleFingerprint: boundRule?.fingerprint,
    });
  }

  /**
   * Re-run a rule for a known set of source items without consulting the
   * monitor cursor. Research recovery uses this path when ingestion already
   * advanced the rule cursor but the corresponding classification run was
   * never materialized.
   */
  async runRuleForItems(input: {
    spaceId: string;
    ruleId: string;
    itemIds: string[];
    monitoringOperationId?: string;
    recoveryScope?: { projectId: string; channelId: string };
    /** Who this run is for (a monitoring's collection: the person it runs as); default the rule's responsible person. */
    actorUserId?: string;
  }): Promise<SourcePostProcessingRunOut | null> {
    if (input.itemIds.length === 0) return null;
    if (input.itemIds.length > SOURCE_POST_PROCESSING_LIMITS.researchStructuredOutputBatchSize) {
      throw new HttpError(
        422,
        `Research structured-output recovery accepts at most ${SOURCE_POST_PROCESSING_LIMITS.researchStructuredOutputBatchSize} source items per run`,
      );
    }
    const repo = new PgSourcePostProcessingRepository(this.db);
    const rule = await repo.getRule(input.spaceId, input.ruleId);
    if (!rule || rule.status !== "active") return null;
    // The rule's own run stands on its own decision (ADR 0040); a Project monitoring's run on the monitoring's basis,
    // which its collection checks at every step (`monitoringExecutionBasis`).
    if (!input.monitoringOperationId) {
      const { workCapabilityRefusal } = await import("../../access/workSubjects.js");
      if (await workCapabilityRefusal(this.db, "source_processing_rule", rule.space_id, rule.id, "execute")) return null;
    }
    if (input.recoveryScope && (rule.project_id !== input.recoveryScope.projectId
      || rule.source_channel_id !== input.recoveryScope.channelId)) return null;
    const connection = await this.requireConnection(rule.space_id, rule.source_channel_id);
    const actions = normalizeActions(rule.actions_json);
    const inputConfig = { ...normalizeInputConfig(rule.input_config_json), window: "explicit" as const };
    const triggerConfig = normalizeTriggerConfig(rule.trigger_config_json, rule.trigger_type);
    await this.enforceSourceTargets(connection, actions);
    this.validateInputContextBinding(rule.project_id, inputConfig, actions);
    const batch = await repo.collectInputBatch({
      spaceId: rule.space_id,
      sourceChannelId: rule.source_channel_id,
      inputConfig,
      cursor: null,
      viewerUserId: input.actorUserId ?? rule.responsible_user_id,
      explicitItemIds: input.itemIds,
    });
    if (batch.items.length === 0 && batch.evidence.length === 0) return null;
    return this.executeBatch({
      rule,
      sourceChannelId: rule.source_channel_id,
      connection,
      agentId: rule.agent_id,
      projectId: rule.project_id,
      triggerType: "items_materialized",
      actorUserId: input.actorUserId ?? rule.responsible_user_id,
      actions,
      inputConfig,
      triggerConfig,
      batch,
      summaryGoal: inputConfig.summary_goal ?? null,
      monitoringOperationId: input.monitoringOperationId,
      expectedBoundProjectId: input.recoveryScope?.projectId,
      expectedRuleFingerprint: input.recoveryScope ? sourceRuleExecutionFingerprint(rule) : undefined,
      executionTimeoutMs: SOURCE_POST_PROCESSING_LIMITS.researchStructuredOutputTimeoutMs,
    });
  }

  async drainRuleNow(
    identity: SpaceUserIdentity,
    connectionId: string,
    ruleId: string,
    expectedConfigFingerprint?:string,
  ): Promise<{ runs: SourcePostProcessingRunOut[]; stopped_reason: string; pending_item_count: number }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const firstRule = await repo.getRule(identity.spaceId, ruleId);
    if (!firstRule || firstRule.source_channel_id !== connectionId) {
      throw new HttpError(404, "Post-processing rule not found");
    }
    await this.requireRuleRun(identity, connectionId, firstRule);
    if(firstRule.project_id)await assertProjectWriter(this.db,identity.spaceId,firstRule.project_id,identity.userId);
    await this.assertAgentUsable(identity,firstRule.agent_id);
    const maxBatches = normalizeInputConfig(firstRule.input_config_json).max_batches_per_event;
    const { runs, stoppedReason: drainedReason } = await this.claimForManualRun(identity.spaceId, ruleId, async () => {
      const runs: SourcePostProcessingRunOut[] = [];
      let stoppedReason = "max_batches_reached";
      for (let index = 0; index < maxBatches; index += 1) {
        const rule = await repo.getRule(identity.spaceId, ruleId);
        if (!rule || rule.source_channel_id !== connectionId) {
          stoppedReason = "rule_missing";
          break;
        }
        if(index===0&&expectedConfigFingerprint&&sourceProcessingRuleFingerprint(rule)!==expectedConfigFingerprint)throw new Error('Source processing rule changed after dispatch');
        const run = await this.executeRule(rule, {
          triggerType: "manual",
          actorUserId: identity.userId,
          force: true,
        });
        runs.push(run);
        if (run.status === "skipped") {
          stoppedReason = "no_inputs";
          break;
        }
        if (run.status !== "succeeded") {
          stoppedReason = "run_failed";
          break;
        }
        if (run.input_item_ids.length === 0) {
          stoppedReason = "no_inputs";
          break;
        }
        if (!windowMovesWithCursor(rule)) {
          stoppedReason = "window_processed";
          break;
        }
      }
      return { runs, stoppedReason };
    });
    let stoppedReason = drainedReason;
    const backlog = await repo.backlog(identity.spaceId, connectionId, identity.userId);
    const ruleBacklog = backlog.rules.find((item) => item.rule_id === ruleId);
    if ((ruleBacklog?.pending_item_count ?? 0) === 0 && stoppedReason === "max_batches_reached") {
      stoppedReason = "drained";
    }
    return {
      runs,
      stopped_reason: stoppedReason,
      pending_item_count: ruleBacklog?.pending_item_count ?? 0,
    };
  }

  async listRuns(
    identity: SpaceUserIdentity,
    connectionId: string,
    limit: number,
    offset: number,
  ): Promise<{ items: SourcePostProcessingRunOut[]; total: number; limit: number; offset: number }> {
    await this.requireReadableConnection(identity, connectionId);
    return new PgSourcePostProcessingRepository(this.db).listRuns(identity.spaceId, connectionId, identity.userId, limit, offset);
  }

  async backlog(identity: SpaceUserIdentity, connectionId: string): Promise<SourcePostProcessingBacklogOut> {
    await this.requireReadableConnection(identity, connectionId);
    return new PgSourcePostProcessingRepository(this.db).backlog(identity.spaceId, connectionId, identity.userId);
  }

  async listDecisions(
    identity: SpaceUserIdentity,
    filters: {
      connectionId?: string | null;
      projectId?: string | null;
      ruleId?: string | null;
      relevance?: string | null;
      excludeNotRelevant?: boolean;
      reviewStatus?: string | null;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: SourcePostProcessingItemDecisionOut[]; total: number; limit: number; offset: number }> {
    if (filters.connectionId) await this.requireReadableConnection(identity, filters.connectionId);
    if (filters.projectId) await assertProjectReadable(this.db, identity.spaceId, filters.projectId, identity.userId);
    return new PgSourcePostProcessingRepository(this.db).listDecisions({
      spaceId: identity.spaceId,
      userId: identity.userId,
      connectionId: filters.connectionId,
      projectId: filters.projectId,
      ruleId: filters.ruleId,
      relevance: filters.relevance ? normalizeItemRelevance(filters.relevance) : null,
      excludeNotRelevant: filters.excludeNotRelevant,
      reviewStatus: filters.reviewStatus ? normalizeDecisionReviewStatus(filters.reviewStatus) : null,
      limit: filters.limit,
      offset: filters.offset,
    });
  }

  /** Space-level source briefing history shown in Library. */
  async listBriefings(
    identity: SpaceUserIdentity,
    filters: {
      connectionId?: string | null;
      projectId?: string | null;
      date?: string | null;
      limit: number;
      offset: number;
    },
  ): Promise<{ items: SourcePostProcessingBriefingDaySummaryOut[]; total: number; limit: number; offset: number }> {
    if (filters.date) assertBriefingDate(filters.date);
    if (filters.connectionId) await this.requireReadableConnection(identity, filters.connectionId);
    if (filters.projectId) await assertProjectReadable(this.db, identity.spaceId, filters.projectId, identity.userId);
    return new PgSourcePostProcessingRepository(this.db).listBriefings({
      spaceId: identity.spaceId,
      userId: identity.userId,
      connectionId: filters.connectionId,
      projectId: filters.projectId,
      date: filters.date,
      limit: filters.limit,
      offset: filters.offset,
    });
  }

  async getBriefing(
    identity: SpaceUserIdentity,
    connectionId: string,
    date: string,
  ): Promise<SourcePostProcessingBriefingDetailOut> {
    assertBriefingDate(date);
    await this.requireReadableConnection(identity, connectionId);
    const briefing = await new PgSourcePostProcessingRepository(this.db).getBriefing({
      spaceId: identity.spaceId,
      userId: identity.userId,
      connectionId,
      date,
    });
    if (!briefing) throw new HttpError(404, "No briefing found for that source and date");
    return briefing;
  }

  async decisionAction(
    identity: SpaceUserIdentity,
    decisionId: string,
    body: Record<string, unknown>,
  ): Promise<{
    decision: SourcePostProcessingItemDecisionOut;
    proposal_id?: string;
    job_ids?: string[];
    run?: SourcePostProcessingRunOut;
  }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const decision = await repo.getDecision(identity.spaceId, identity.userId, decisionId);
    if (!decision) throw new HttpError(404, "Post-processing decision not found");
    const connection = await this.requireConnection(identity.spaceId, decision.source_channel_id);
    const action = requiredString(body.action, "action");
    if (action === "queue_content" || action === "extract_evidence") {
      if ((await contentRowDecision(this.db, identity, "source_item", decision.source_item_id)) !== "full") {
        throw new HttpError(404, "Post-processing decision not found");
      }
    }
    if (action === "select" || action === "triage" || action === "ignore") {
      return {
        decision: await repo.updateDecisionReview({
          spaceId: identity.spaceId,
          userId: identity.userId,
          decisionId,
          reviewStatus: action === "ignore" ? "ignored" : "accepted",
          action: { [action]: { at: new Date().toISOString(), by_user_id: identity.userId } },
        }),
      };
    }
    if (action === "queue_content") {
      return withQueryableTransaction(this.db, async (db) => {
        const txRepo = new PgSourcePostProcessingRepository(db);
        await txRepo.lockBatchContentStates(identity.spaceId, [decision.source_item_id]);
        const jobIds = await txRepo.queueFullTextExtractionForItems({
          spaceId: identity.spaceId,
          connection,
          itemIds: [decision.source_item_id],
          requesterUserId: identity.userId,
          requestedByUserId: identity.userId,
          metadata: {
            source: "source_post_processing_decision_review",
            text_requested: true,
            source_post_processing_decision_id: decision.id,
          },
        });
        if (!jobIds.length) return { decision, job_ids: jobIds };
        return {
          decision: await txRepo.updateDecisionReview({
            spaceId: identity.spaceId,
            userId: identity.userId,
            decisionId,
            reviewStatus: "queued",
            action: { queue_content: { at: new Date().toISOString(), by_user_id: identity.userId, job_ids: jobIds } },
          }),
          job_ids: jobIds,
        };
      });
    }
    if (action === "extract_evidence") {
      const item = await this.loadDecisionItem(identity, decision.source_item_id);
      if (!item) throw new HttpError(404, "Source item not found");
      const evidenceId = await repo.insertEvidence({
        spaceId: identity.spaceId,
        item,
        artifactId: null,
        title: item.title,
        content: item.excerpt || item.title,
        createdByUserId: identity.userId,
        createdByAgentId: null,
        createdByRunId: null,
        metadata: {
          source: "source_post_processing_decision_review",
          source_post_processing_decision_id: decision.id,
          relevance: decision.relevance,
        },
      });
      if (decision.project_id) {
        await repo.linkEvidenceToProject({
          spaceId: identity.spaceId,
          evidenceId,
          projectId: decision.project_id,
          createdByUserId: identity.userId,
          createdByAgentId: null,
          createdByRunId: null,
          reason: `source_post_processing_decision:${decision.id}`,
        });
      }
      return {
        decision: await repo.updateDecisionReview({
          spaceId: identity.spaceId,
          userId: identity.userId,
          decisionId,
          reviewStatus: "accepted",
          action: { extract_evidence: { at: new Date().toISOString(), by_user_id: identity.userId, evidence_id: evidenceId } },
        }),
      };
    }
    if (action === "create_proposal") {
      const item = await this.loadDecisionItem(identity, decision.source_item_id);
      if (!item) throw new HttpError(404, "Source item not found");
      const proposalMarkdown = [
        `# ${item.title}`,
        "",
        item.excerpt ? `Excerpt: ${item.excerpt}` : null,
        item.source_uri ? `Source: ${item.source_uri}` : null,
      ].filter(Boolean).join("\n\n");
      const proposalId = await repo.insertProposal({
        spaceId: identity.spaceId,
        runId: null,
        agentId: null,
        userId: identity.userId,
        projectId: decision.project_id,
        title: `Review source candidate: ${item.title}`,
        summary: proposalMarkdown,
        // The same rule the batch path uses, not the item's own visibility: a
        // `space_shared` item served at `summary` has its excerpt withheld from
        // most readers, and a Space-wide Proposal carrying that excerpt is the
        // withholding undone. One item is still a list of one.
        visibility: narrowestItemVisibility([item]),
        payload: {
          operation: "create",
          proposed_content: proposalMarkdown,
          source_refs: [{ type: "source_item", id: item.id }],
          metadata: {
            generated_by: "source_post_processing_decision_review",
            source_post_processing_decision_id: decision.id,
            source_channel_id: decision.source_channel_id,
            project_id: decision.project_id,
          },
        },
      });
      return {
        decision: await repo.updateDecisionReview({
          spaceId: identity.spaceId,
          userId: identity.userId,
          decisionId,
          reviewStatus: "proposed",
          action: { create_proposal: { at: new Date().toISOString(), by_user_id: identity.userId, proposal_id: proposalId } },
        }),
        proposal_id: proposalId,
      };
    }
    if (action === "rerun_item" || action === "deep_analysis") {
      const rule = decision.rule_id ? await repo.getRule(identity.spaceId, decision.rule_id) : null;
      if (!rule) throw new SourceProcessingInputError(422, action === "rerun_item" ? "Decision rerun requires an existing rule" : "Deep analysis requires a rule-backed decision");
      if (action === "deep_analysis" && (rule.status !== "active" || !normalizeInputConfig(rule.input_config_json).deep_analysis.enabled)) {
        throw new SourceProcessingInputError(422, "Deep analysis is not enabled for this rule or item.");
      }
      // Agent work never runs in the request: one single-attempt Job intent for
      // the existing post-processing worker, which rechecks current authority
      // and the admitted rule configuration before any external effect. A
      // pending intent is reusable only if it represents the same admitted work.
      const configFingerprint = sourceProcessingRuleFingerprint(rule);
      const executionFingerprint = action === "deep_analysis" ? sourceRuleExecutionFingerprint(rule) : undefined;
      const pending = (await this.db.query<{ id: string; rule_id: string | null; config_fingerprint: string | null; execution_fingerprint: string | null }>(
        `SELECT id, payload_json->>'rule_id' AS rule_id,
                payload_json->>'expected_config_sha256' AS config_fingerprint,
                payload_json->>'expected_rule_fingerprint' AS execution_fingerprint
           FROM jobs WHERE space_id=$1 AND user_id=$2 AND job_type=$3 AND payload_json->>'phase'='manual_decision'
            AND payload_json->>'decision_id'=$4 AND payload_json->>'mode'=$5 AND status IN ('pending','claimed','running') ORDER BY created_at LIMIT 1`,
        [identity.spaceId, identity.userId, SOURCE_POST_PROCESSING_EVENT_JOB_TYPE, decision.id, action],
      )).rows[0];
      if (pending && (pending.rule_id !== rule.id || pending.config_fingerprint !== configFingerprint
        || (executionFingerprint !== undefined && pending.execution_fingerprint !== executionFingerprint))) {
        throw new SourceProcessingInputError(409, "The queued analysis uses a different rule configuration. Submit again after it settles.", {
          code: "source_processing_pending_rule_changed",
        });
      }
      const jobId = pending?.id ?? (await new PgJobQueueRepository(this.db).enqueue({
        space_id: identity.spaceId,
        user_id: identity.userId,
        job_type: SOURCE_POST_PROCESSING_EVENT_JOB_TYPE,
        max_attempts: 1,
        payload: {
          phase: "manual_decision", mode: action, user_id: identity.userId, decision_id: decision.id, rule_id: rule.id,
          expected_config_sha256: configFingerprint,
          ...(executionFingerprint ? { expected_rule_fingerprint: executionFingerprint } : {}),
        },
      })).id;
      return {
        decision: await repo.updateDecisionReview({
          spaceId: identity.spaceId,
          userId: identity.userId,
          decisionId,
          reviewStatus: "rerun",
          action: { [action]: { at: new Date().toISOString(), by_user_id: identity.userId, job_id: jobId } },
        }),
        job_ids: [jobId],
      };
    }
    if (action === "dismiss") {
      return {
        decision: await repo.updateDecisionReview({
          spaceId: identity.spaceId,
          userId: identity.userId,
          decisionId,
          reviewStatus: "dismissed",
          action: { dismiss: { at: new Date().toISOString(), by_user_id: identity.userId } },
        }),
      };
    }
    throw new HttpError(422, "Unsupported post-processing decision action");
  }

  /**
   * Executes one queued decision rerun / deep analysis (see decisionAction)
   * under current authority: the reviewer still reaches the decision and its
   * Source, and the rule configuration is the admitted one. Called only by
   * the post-processing worker, outside any request transaction.
   */
  async executeDecisionDispatch(identity: SpaceUserIdentity, decisionId: string, mode: "rerun_item" | "deep_analysis", expectedConfig: string, jobId: string, expectedExecutionFingerprint?: string): Promise<{ source_post_processing_run_id: string | null; status: string; decision_id: string }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const decision = await repo.getDecision(identity.spaceId, identity.userId, decisionId);
    if (!decision) throw new Error("Post-processing decision unavailable");
    const connection = await this.requireConnection(identity.spaceId, decision.source_channel_id);
    const rule = decision.rule_id ? await repo.getRule(identity.spaceId, decision.rule_id) : null;
    if (!rule || sourceProcessingRuleFingerprint(rule) !== expectedConfig) {
      if (mode === "deep_analysis") return { source_post_processing_run_id: null, status: "skipped", decision_id: decisionId };
      throw new Error("Source processing rule changed after dispatch");
    }
    let run: SourcePostProcessingRunOut | null;
    if (mode === "rerun_item") {
      const inputConfig = { ...normalizeInputConfig(rule.input_config_json), window: "explicit" as const };
      const batch = await repo.collectInputBatch({
        spaceId: identity.spaceId,
        sourceChannelId: decision.source_channel_id,
        inputConfig,
        cursor: null,
        viewerUserId: identity.userId,
        explicitItemIds: [decision.source_item_id],
      });
      run = await this.executeBatch({
        rule,
        sourceChannelId: decision.source_channel_id,
        connection,
        agentId: rule.agent_id,
        projectId: rule.project_id,
        triggerType: "manual",
        actorUserId: identity.userId,
        actions: normalizeActions(rule.actions_json),
        inputConfig,
        triggerConfig: normalizeTriggerConfig(rule.trigger_config_json, "manual"),
        batch,
        summaryGoal: inputConfig.summary_goal ?? null,
      });
    } else {
      run = await this.runDeepAnalysisForItems({
        spaceId: identity.spaceId,
        ruleId: rule.id,
        itemIds: [decision.source_item_id],
        actorUserId: identity.userId,
        sourceRunId: decision.run_id,
        triggerType: "manual",
        dispatch: {
          channelId: decision.source_channel_id,
          fingerprint: expectedConfig,
          executionFingerprint: expectedExecutionFingerprint ?? sourceRuleExecutionFingerprint(rule),
        },
      }).catch(error => {
        if (error instanceof BoundSourceRuleChangedError) return null;
        throw error;
      });
    }
    if (run && run.status !== "skipped") {
      await repo.updateDecisionReview({
        spaceId: identity.spaceId,
        userId: identity.userId,
        decisionId,
        reviewStatus: "rerun",
        action: { [mode]: { at: new Date().toISOString(), by_user_id: identity.userId, job_id: jobId, run_id: run.id } },
      });
    }
    return { source_post_processing_run_id: run?.id ?? null, status: run?.status ?? "skipped", decision_id: decisionId };
  }

  /**
   * Pre-effect admission of a one-off run, in the caller's transaction:
   * readable inputs from exactly one Source, actions and derived-import
   * targets, a usable (or ensured default) Agent, Project writer and context
   * binding. The result is the frozen intent the worker executes.
   */
  async admitOneOff(identity: SpaceUserIdentity, body: Record<string, unknown>): Promise<SourceOneOffIntent> {
    const itemIds = stringList(body.source_item_ids);
    const evidenceIds = stringList(body.evidence_ids);
    if (!itemIds.length && !evidenceIds.length) {
      throw new SourceProcessingInputError(422, "At least one source_item_id or evidence_id is required");
    }
    const sourceChannelId = await this.resolveOneOffSourceConnection(identity.spaceId, itemIds, evidenceIds, identity.userId);
    const connection = await this.requireConnection(identity.spaceId, sourceChannelId);
    const actionsJson = (body.actions_json ?? { batch_digest: true }) as Record<string, unknown>;
    const actions = normalizeActions(actionsJson);
    this.assertActions(actions);
    await this.enforceSourceTargets(connection, actions);
    const agentId = await this.resolveAgentId(identity, optionalString(body.agent_id));
    const projectId = optionalString(body.project_id);
    if (projectId) await assertProjectWriter(this.db, identity.spaceId, projectId, identity.userId);
    this.validateInputContextBinding(projectId, normalizeInputConfig(body.input_config_json), actions);
    return {
      source_item_ids: itemIds, evidence_ids: evidenceIds, source_channel_id: sourceChannelId, agent_id: agentId, project_id: projectId,
      actions_json: actionsJson,
      input_config_json: (body.input_config_json ?? null) as Record<string, unknown> | null,
      trigger_config_json: (body.trigger_config_json ?? null) as Record<string, unknown> | null,
      summary_goal: optionalString(body.summary_goal),
    };
  }

  /** Executes an admitted one-off intent (worker only); admission is repeated under current authority. */
  async runOneOff(
    identity: SpaceUserIdentity,
    body: SourceOneOffIntent,
  ): Promise<SourcePostProcessingRunOut & { artifact_id: string | null; proposal_ids: string[]; summary_preview: string }> {
    const admitted = await this.admitOneOff(identity, { ...body });
    if (admitted.source_channel_id !== body.source_channel_id) throw new Error("One-off inputs changed Source after dispatch");
    const { source_item_ids: itemIds, evidence_ids: evidenceIds, source_channel_id: sourceChannelId, agent_id: agentId, project_id: projectId } = admitted;
    const repo = new PgSourcePostProcessingRepository(this.db);
    const connection = await this.requireConnection(identity.spaceId, sourceChannelId);
    const actions = normalizeActions(admitted.actions_json);
    const batch = await repo.collectInputBatch({
      spaceId: identity.spaceId,
      sourceChannelId,
      inputConfig: {
        ...normalizeInputConfig(body.input_config_json),
        window: "explicit",
      },
      cursor: null,
      viewerUserId: identity.userId,
      explicitItemIds: itemIds,
      explicitEvidenceIds: evidenceIds,
    });
    const run = await this.executeBatch({
      rule: null,
      sourceChannelId,
      connection,
      agentId,
      projectId,
      triggerType: "manual",
      actorUserId: identity.userId,
      actions,
      inputConfig: { ...normalizeInputConfig(body.input_config_json), window: "explicit" },
      triggerConfig: normalizeTriggerConfig(body.trigger_config_json, "manual"),
      batch,
      summaryGoal: optionalString(body.summary_goal),
    });
    return {
      ...run,
      artifact_id: run.output_artifact_ids[0] ?? null,
      proposal_ids: run.output_proposal_ids,
      summary_preview: excerptHead(run.summary ?? "", 500),
    };
  }

  async fireSourceEvent(input: {
    spaceId: string;
    sourceChannelId: string;
    newItemCount: number;
  }): Promise<{
    matched: number;
    fired: number;
    skipped: Array<{ rule_id: string; reason: string }>;
    successful_runs: Array<{ run_id: string; project_id: string | null; source_channel_id: string; source_item_ids: string[]; user_id: string | null }>;
  }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const rules = await repo.listActiveRulesForSource(
      input.spaceId,
      input.sourceChannelId,
      "items_materialized",
    );
    const skipped: Array<{ rule_id: string; reason: string }> = [];
    const successfulRuns: Array<{ run_id: string; project_id: string | null; source_channel_id: string; source_item_ids: string[]; user_id: string | null }> = [];
    let fired = 0;
    for (const rule of rules) {
      const triggerConfig = normalizeTriggerConfig(rule.trigger_config_json, rule.trigger_type);
      if (input.newItemCount < triggerConfig.min_new_items) {
        skipped.push({ rule_id: rule.id, reason: "below_min_new_items" });
        continue;
      }
      if (inCooldown(rule.last_fired_at, triggerConfig.cooldown_seconds)) {
        skipped.push({ rule_id: rule.id, reason: "cooldown" });
        continue;
      }
      try {
        const claimed = await tryWithJobAdvisoryLock(this.db, ruleClaimKey(rule.space_id, rule.id), async () => {
          // Re-read under the claim: a run that just finished moved the cursor.
          const current = await repo.getRule(rule.space_id, rule.id);
          return current && current.status === "active" ? this.drainActiveRuleFromEvent(current) : null;
        });
        if (!claimed.acquired) {
          skipped.push({ rule_id: rule.id, reason: "run_in_flight" });
          continue;
        }
        const result = claimed.value ?? { runs: [], stopped_reason: "rule_inactive" };
        if (result.runs.length === 0 || result.runs.every((run) => run.status === "skipped")) {
          skipped.push({ rule_id: rule.id, reason: "no_inputs" });
        } else {
          const succeeded = result.runs.filter((run) => run.status === "succeeded");
          fired += succeeded.length;
          successfulRuns.push(...succeeded.map((run) => ({
            run_id: run.id,
            project_id: run.project_id,
            source_channel_id: run.source_channel_id,
            source_item_ids: run.input_item_ids,
            user_id: run.triggered_by_user_id,
          })));
          if (result.stopped_reason === "run_failed") skipped.push({ rule_id: rule.id, reason: "run_failed" });
        }
      } catch (error) {
        if (error instanceof JobDeferredError || isTransientPostProcessingError(error)) throw error;
        skipped.push({ rule_id: rule.id, reason: error instanceof Error ? error.message : "run_failed" });
      }
    }
    return { matched: rules.length, fired, skipped, successful_runs: successfulRuns };
  }

  /**
   * Fire only while the saved rule is still scheduled. A competing run holds
   * the same cursor claim, so a second pass would repeat it.
   */
  async fireScheduledRule(rule: SourcePostProcessingRuleRow): Promise<SourcePostProcessingRunOut | null> {
    const claimed = await tryWithJobAdvisoryLock(this.db, ruleClaimKey(rule.space_id, rule.id), async () => {
      const current = await new PgSourcePostProcessingRepository(this.db).getRule(rule.space_id, rule.id);
      if (!current || current.trigger_type !== "schedule" || current.status !== "active") return null;
      try {
        return await this.executeRule(current, {
          triggerType: "schedule",
          actorUserId: current.responsible_user_id,
        });
      } catch (error) {
        if (error instanceof ScheduledSourceRuleChangedError) return null;
        // Refused by the work decision: nothing ran, and the schedule's next slot decides again.
        if (error instanceof Error && error.name === "WorkAuthorityRefusal") return null;
        throw error;
      }
    });
    return claimed.acquired ? claimed.value : null;
  }

  /**
   * A person's run of a rule holds the rule's claim for its whole length. A
   * rule already being run (by anyone, or by the scheduler or a source event)
   * is refused rather than run twice over the same cursor window.
   */
  private async claimForManualRun<T>(spaceId: string, ruleId: string, fn: () => Promise<T>): Promise<T> {
    const claimed = await withSourceClaim(ruleId, entered =>
      tryWithDedicatedSessionAdvisoryLock(this.db, ruleClaimKey(spaceId, ruleId), () => { entered(); return fn(); }));
    if (!claimed.acquired) throw new SourceDispatchBusyError("This post-processing rule is already running; wait for that run to finish.",ruleId);
    return claimed.value;
  }

  private async drainActiveRuleFromEvent(
    initialRule: SourcePostProcessingRuleRow,
  ): Promise<{ runs: SourcePostProcessingRunOut[]; stopped_reason: string }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const maxBatches = normalizeInputConfig(initialRule.input_config_json).max_batches_per_event;
    const runs: SourcePostProcessingRunOut[] = [];
    let stoppedReason = "max_batches_reached";
    for (let index = 0; index < maxBatches; index += 1) {
      const rule = index === 0 ? initialRule : await repo.getRule(initialRule.space_id, initialRule.id);
      if (!rule || rule.status !== "active") {
        stoppedReason = "rule_inactive";
        break;
      }
      const run = await this.executeRule(rule, {
        triggerType: "items_materialized",
        actorUserId: rule.responsible_user_id,
      });
      runs.push(run);
      if (run.status === "skipped") {
        stoppedReason = "no_inputs";
        break;
      }
      if (run.status !== "succeeded") {
        stoppedReason = "run_failed";
        break;
      }
      if (run.input_item_ids.length === 0) {
        stoppedReason = "no_inputs";
        break;
      }
      if (!windowMovesWithCursor(rule)) {
        stoppedReason = "window_processed";
        break;
      }
    }
    return { runs, stopped_reason: stoppedReason };
  }

  private async executeRule(
    rule: SourcePostProcessingRuleRow,
    options: {
      triggerType: SourcePostProcessingTriggerType;
      actorUserId: string;
      force?: boolean;
    },
  ): Promise<SourcePostProcessingRunOut> {
    if (rule.status !== "active" && !options.force) {
      throw new HttpError(409, "Post-processing rule is not active");
    }
    // Unattended (its schedule, new items): the work decision as the rule itself, read now (ADR 0040) — its status, its
    // Project and its responsible person's live standing. A person's run is decided as that person by its own route.
    if (!options.force) {
      const { assertWorkCapability } = await import("../../access/workSubjects.js");
      await assertWorkCapability(this.db, "source_processing_rule", rule.space_id, rule.id, "execute");
    }
    const expectedRuleFingerprint = options.triggerType === "schedule" ? sourceRuleExecutionFingerprint(rule) : undefined;
    if (await this.researchQuestionDrift(rule)) {
      const repo = new PgSourcePostProcessingRepository(this.db);
      const cursor = cursorWatermark(rule.cursor_json);
      const run = await repo.createRun({
        expectedRuleFingerprint,
        spaceId: rule.space_id,
        ruleId: rule.id,
        sourceChannelId: rule.source_channel_id,
        agentId: rule.agent_id,
        projectId: rule.project_id,
        triggeredByUserId: options.actorUserId,
        triggerType: options.triggerType,
        inputItemIds: [],
        inputEvidenceIds: [],
        cursorBefore: cursor,
        cursorAfter: cursor,
      });
      await repo.recordRuleRun(rule.space_id, rule.id);
      return repo.markRunFinished({
        runId: run.id,
        spaceId: rule.space_id,
        status: "skipped",
        summary: "Research question changed; source processing is paused until the new question is applied to future runs.",
      });
    }
    const refused = await this.grantedRuleRefusal(rule, options.actorUserId, options.triggerType === "manual");
    if (refused) {
      const repo = new PgSourcePostProcessingRepository(this.db);
      const cursor = cursorWatermark(rule.cursor_json);
      // The refusal paused the rule itself, so this record of it is not bound to the rule's earlier configuration.
      const run = await repo.createRun({
        expectedRuleFingerprint: undefined, spaceId: rule.space_id, ruleId: rule.id, sourceChannelId: rule.source_channel_id, agentId: rule.agent_id,
        projectId: rule.project_id, triggeredByUserId: options.actorUserId, triggerType: options.triggerType,
        inputItemIds: [], inputEvidenceIds: [], cursorBefore: cursor, cursorAfter: cursor,
      });
      return repo.markRunFinished({ runId: run.id, spaceId: rule.space_id, status: "skipped", summary: refused });
    }
    const connection = await this.requireConnection(rule.space_id, rule.source_channel_id);
    const actions = normalizeActions(rule.actions_json);
    const inputConfig = effectiveInputConfig(rule);
    const triggerConfig = normalizeTriggerConfig(rule.trigger_config_json, rule.trigger_type);
    await this.enforceSourceTargets(connection, actions);
    this.validateInputContextBinding(rule.project_id, inputConfig, actions);
    const repo = new PgSourcePostProcessingRepository(this.db);
    const batch = await repo.collectInputBatch({
      spaceId: rule.space_id,
      sourceChannelId: rule.source_channel_id,
      inputConfig,
      cursor: cursorWatermark(rule.cursor_json),
      viewerUserId: options.actorUserId,
    });
    if (batch.items.length === 0 && batch.evidence.length === 0 && triggerConfig.skip_when_no_new_items) {
      const run = await repo.createRun({
        expectedRuleFingerprint,
        spaceId: rule.space_id,
        ruleId: rule.id,
        sourceChannelId: rule.source_channel_id,
        agentId: rule.agent_id,
        projectId: rule.project_id,
        triggeredByUserId: options.actorUserId,
        triggerType: options.triggerType,
        inputItemIds: [],
        inputEvidenceIds: [],
        cursorBefore: batch.cursorBefore,
        cursorAfter: batch.cursorAfter,
      });
      await repo.recordRuleRun(rule.space_id, rule.id);
      return repo.markRunFinished({
        runId: run.id,
        spaceId: rule.space_id,
        status: "skipped",
        noMatch: true,
        summary: "No new source items matched this rule.",
      });
    }
    return this.executeBatch({
      rule,
      expectedRuleFingerprint,
      sourceChannelId: rule.source_channel_id,
      connection,
      agentId: rule.agent_id,
      projectId: rule.project_id,
      triggerType: options.triggerType,
      actorUserId: options.actorUserId,
      actions,
      inputConfig,
      triggerConfig,
      batch,
      summaryGoal: inputConfig.summary_goal ?? null,
    });
  }

  private async researchQuestionDrift(rule: SourcePostProcessingRuleRow): Promise<boolean> {
    if (!rule.project_id || !isAutoResearchRuleName(rule.name)) return false;
    const result = await this.db.query<{ workflow_state_json: unknown }>(
      `SELECT workflow.state_json AS workflow_state_json
         FROM project_research_workflows workflow
         JOIN space_objects object ON object.id=workflow.object_id AND object.space_id=workflow.space_id
        WHERE workflow.space_id=$1 AND workflow.project_id=$2 AND workflow.status IN ('active','paused')
        ORDER BY object.updated_at DESC
        LIMIT 1`,
      [rule.space_id, rule.project_id],
    );
    const row = result.rows[0];
    if (!row) return false;
    // The pinned Inquiry Thread is the sole Question authority; there is
    // nothing to compare drift against once the Workflow has no scope yet.
    const pinned = normalizeThreadScope(objectValue(row.workflow_state_json).thread_scope)[0];
    if (!pinned) return false;
    return (await checkPinnedThreadDrift(this.db, rule.space_id, rule.project_id, pinned)).drifted;
  }

  private async executeBatch(input: {
    rule: SourcePostProcessingRuleRow | null;
    expectedRuleFingerprint?: string;
    expectedBoundProjectId?: string | null;
    sourceChannelId: string;
    connection: SourceConnectionRow;
    agentId: string;
    projectId: string | null;
    triggerType: SourcePostProcessingTriggerType;
    actorUserId: string;
    actions: SourcePostProcessingActions;
    inputConfig: SourcePostProcessingInputConfig;
    triggerConfig: SourcePostProcessingTriggerConfig;
    batch: SourcePostProcessingInputBatch;
    summaryGoal: string | null;
    executionTimeoutMs?: number;
    monitoringOperationId?: string;
  }): Promise<SourcePostProcessingRunOut> {
    if(await monitoringChannel(this.db,input.connection.space_id,input.sourceChannelId)){
      if(!input.monitoringOperationId)throw new HttpError(409,"Use the bounded Project monitoring operation");
      if(input.actions.batch_digest||input.actions.per_item_summary||input.actions.extract_evidence||input.actions.create_proposals||!input.actions.mark_items||input.inputConfig.deep_analysis.enabled||input.inputConfig.candidate_prefilter.enabled||input.inputConfig.retrieval_context.enabled||input.inputConfig.content_source!=='excerpt_only')throw new HttpError(409,'Monitoring processing rule changed beyond the confirmed contract');
      await assertMonitoringProcessingContract(this.db,input.connection.space_id,input.monitoringOperationId,{channelId:input.sourceChannelId,ruleId:input.rule?.id??null,agentId:input.agentId,profile:input.inputConfig.relevance_profile,summaryGoal:input.inputConfig.summary_goal??null,outputInstructions:input.inputConfig.output_instructions??null});
      await consumeMonitoringBudget(this.db,input.connection.space_id,input.monitoringOperationId,"model_runs",1);
    }
    if (input.rule && await this.researchQuestionDrift(input.rule)) {
      throw new HttpError(409, "Research question changed; apply it to future runs before processing this item");
    }
    const repo = new PgSourcePostProcessingRepository(this.db);
    const boundRule = input.rule && (input.expectedBoundProjectId !== undefined || input.expectedRuleFingerprint) ? {
      projectId: input.expectedBoundProjectId === undefined ? input.projectId : input.expectedBoundProjectId,
      ruleId: input.rule.id,
      channelId: input.sourceChannelId,
      fingerprint: input.expectedRuleFingerprint,
    } : undefined;
    const batch = fitBatchToPromptBudget(
      input.batch,
      input.inputConfig,
      promptBudgetCharsFor(await this.agentModelName(input.connection.space_id, input.agentId)),
    );
    // Trimming is not free: the items left behind carry no decision, so the
    // Research recovery loop re-queues them as another batch and the reviewer
    // gets another gate. Say so in the run rather than dropping them quietly.
    const trimmedItemCount = input.batch.items.length - batch.items.length;
    const prefilter = await this.prefilterCandidateBatch({
      connection: input.connection,
      projectId: input.projectId,
      actorUserId: input.actorUserId,
      actions: input.actions,
      inputConfig: input.inputConfig,
      batch,
      summaryGoal: input.summaryGoal,
    });
    const promptBatch = prefilter.promptBatch;
    const itemIds = batch.items.map((item) => item.id);
    const evidenceIds = batch.evidence.map((row) => row.id);
    const promptItemIds = promptBatch.items.map((item) => item.id);
    const postRun = await repo.createRun({
      expectedRuleFingerprint: input.expectedRuleFingerprint,
      expectedBoundProjectId: input.expectedBoundProjectId,
      spaceId: input.connection.space_id,
      ruleId: input.rule?.id ?? null,
      sourceChannelId: input.sourceChannelId,
      agentId: input.agentId,
      projectId: input.projectId,
      triggeredByUserId: input.actorUserId,
      triggerType: input.triggerType,
      inputItemIds: itemIds,
      inputEvidenceIds: evidenceIds,
      cursorBefore: batch.cursorBefore,
      cursorAfter: batch.cursorAfter,
    });
    let retrievalContext: SourcePostProcessingRetrievalContextSnapshot = disabledRetrievalContext(
      input.inputConfig.retrieval_context.domains,
    );
    let agentOutputPreview: string | null = null;
    let evidenceCardPromptHash: string | null = null;
    try {
      await assertSourcePromptEgressAllowed(this.db, input.connection, input.agentId);
      const evidenceCardPrompt = input.projectId && input.inputConfig.processing_phase === "deep_analysis"
        ? await resolveProjectResearchEvidenceCardPrompt(this.db, {
            spaceId: input.connection.space_id,
            userId: input.actorUserId,
            projectId: input.projectId,
            agentId: input.agentId,
          })
        : null;
      evidenceCardPromptHash = evidenceCardPrompt?.resolveResult.rendered_hash ?? null;
      retrievalContext = await this.buildRetrievalContext({
        connection: input.connection,
        projectId: input.projectId,
        actorUserId: input.actorUserId,
        agentId: input.agentId,
        runtimeProfileId: input.inputConfig.runtime_profile_id ?? null,
        inputConfig: input.inputConfig,
        batch,
        summaryGoal: input.summaryGoal,
        spend: this.retrievalContextSpend(input),
      });
      // Only a rule that requires the text has it prepared; one that prefers it uses what exists and else the abstract.
      const unavailablePdfs = input.inputConfig.content_source === "require_extracted_text_for_candidates"
        ? await this.preparePdfTexts({ spaceId: input.connection.space_id, userId: input.actorUserId }, promptItemIds) : new Map<string, string>();
      const extractedText = input.inputConfig.content_source === "excerpt_only"
        ? { snippets: new Map<string, string>(), sources: [] }
        : await repo.loadExtractedTextInputs(input.connection.space_id, promptItemIds, 2400, input.actorUserId);
      const extractedTextSnippets = extractedText.snippets;
      if (input.inputConfig.content_source === "prefer_extracted_text_for_candidates") {
        for (const id of await repo.itemsOfSavedPdf(input.connection.space_id, promptItemIds.filter((item) => !extractedTextSnippets.has(item))))
          unavailablePdfs.set(id, "none was extracted for this person yet, so the item's abstract was used");
      }
      const replacedEvidence = await repo.replacedTextEvidence(input.connection.space_id, promptBatch.evidence.map((row) => row.id));
      const promptEvidence = promptBatch.evidence.filter((row) => !replacedEvidence.has(row.id));
      if (
        input.inputConfig.content_source === "require_extracted_text_for_candidates" &&
        promptItemIds.some((id) => !extractedTextSnippets.has(id))
      ) {
        if (unavailablePdfs.size) throw new HttpError(409, `This post-processing rule requires extracted text. ${unavailablePdfNote(unavailablePdfs)}`);
        throw new HttpError(409, "This post-processing rule requires extracted text, but no input items have extracted text yet.");
      }
      const agentRun = await this.createAndExecuteAgentRun({
        spaceId: input.connection.space_id,
        userId: input.actorUserId,
        agentId: input.agentId,
        projectId: input.projectId,
        prompt: input.summaryGoal ?? input.inputConfig.summary_goal ?? promptForActions(input.actions),
        triggerType: input.triggerType,
        instruction: [renderInstruction({
          connection: input.connection,
          items: promptBatch.items,
          evidence: promptEvidence,
          actions: input.actions,
          inputConfig: input.inputConfig,
          triggerConfig: input.triggerConfig,
          retrievalContext,
          extractedTextSnippets,
          candidatePrefilter: prefilter.metadata,
        }), evidenceCardPrompt?.instruction].filter(Boolean).join("\n\n"),
        runtimeProfileId: input.inputConfig.runtime_profile_id ?? null,
        structuredOutputContract: input.inputConfig.structured_output_schema_id === "source_post_processing.result.v1"
          ? SOURCE_POST_PROCESSING_OUTPUT_CONTRACT
          : null,
        postProcessingRunId: postRun.id,
        retrievalContext,
        frozenInputs: postProcessingRunInputs({
          postProcessingRunId: postRun.id,
          connectionId: input.connection.id,
          itemIds: promptItemIds,
          evidenceIds: promptEvidence.map((row) => row.id),
          extractedText: extractedText.sources,
          retrievalContext,
        }),
        boundRule,
        monitoringOperationId: input.monitoringOperationId,
        executionTimeoutMs: input.executionTimeoutMs,
      });
      if (agentRun.status !== "succeeded" && agentRun.status !== "degraded") {
        const agentOutput = runOutputResult(agentRun.output_json);
        const structuredOutputDiagnostics = recordValue(agentOutput.structured_output_diagnostics);
        return repo.markRunFinished({
          runId: postRun.id,
          spaceId: input.connection.space_id,
          status: "failed",
          agentRunId: agentRun.id,
          retrievalContext: retrievalContext as unknown as Record<string, unknown>,
          summary: "Agent run failed.",
          errorJson: {
            agent_run_id: agentRun.id,
            agent_run_status: agentRun.status,
            agent_run_error_code: errorCodeFromRun(agentRun),
            agent_run_model_provider_id: agentRun.model_provider_id,
            error_message: agentRun.error_message ?? null,
            ...(Object.keys(structuredOutputDiagnostics).length > 0
              ? { structured_output_diagnostics: structuredOutputDiagnostics }
              : {}),
          },
        });
      }
      const output = structuredOutput(agentRun, input.inputConfig.structured_output_schema_id ?? null);
      agentOutputPreview = excerptHead(output, 1200);
      if (!output.trim()) {
        return repo.markRunFinished({
          runId: postRun.id,
          spaceId: input.connection.space_id,
          status: "failed",
          agentRunId: agentRun.id,
          retrievalContext: retrievalContext as unknown as Record<string, unknown>,
          summary: "Agent run returned no output.",
          errorJson: { error_code: "empty_agent_output" },
        });
      }
      const result = parsePostProcessingResult(
        output,
        input.actions,
        input.inputConfig,
        promptItemIds,
        retrievalContextRefs(retrievalContext),
      );
      result.item_decisions = mergeSyntheticItemDecisions(result.item_decisions, prefilter.syntheticDecisions);
      // A run's outputs and its cursor advance commit together: a step that
      // fails part-way must not leave a digest or Evidence behind for a batch
      // the cursor will hand to the next run again.
      const materialized = await withQueryableTransaction(this.db, async (db) => {
        const txRepo = new PgSourcePostProcessingRepository(db);
        // Take the cursor writer's rule lock directly to avoid a lock upgrade.
        const advancesCursor = input.inputConfig.window !== "explicit";
        if (boundRule) {
          await txRepo.lockActiveBoundRule(input.connection.space_id, boundRule.projectId, boundRule.ruleId, boundRule.channelId, boundRule.fingerprint,
            advancesCursor ? "NO KEY UPDATE" : "SHARE");
        } else {
          if (input.projectId) await lockActiveProjectForMutation(db, input.connection.space_id, input.projectId, { allowForeignKeyChecks: true });
          if (input.rule && advancesCursor) await txRepo.lockProcessingRuleForCursor(input.rule.space_id, input.rule.id);
        }
        const outputs = await new SourcePostProcessingService(db, this.config).materializeOutputs({
          triggerType: input.triggerType,
          sourceChannelId: input.sourceChannelId,
          connection: input.connection,
          rule: input.rule,
          postProcessingRunId: postRun.id,
          agentRun,
          actorUserId: input.actorUserId,
          items: batch.items,
          evidence: batch.evidence,
          promptItemIds,
          promptEvidenceIds: promptBatch.evidence.map((row) => row.id),
          actions: input.actions,
          inputConfig: input.inputConfig,
          cursorBefore: batch.cursorBefore,
          cursorAfter: batch.cursorAfter,
          retrievalContext,
          result,
          evidenceCardPromptHash,
        });
        if (input.rule && advancesCursor) {
          await txRepo.advanceRuleCursor({
            spaceId: input.rule.space_id,
            ruleId: input.rule.id,
            cursor: batch.cursorAfter,
          });
          await txRepo.recordRuleRun(input.rule.space_id, input.rule.id);
        }
        return outputs;
      });
      return repo.markRunFinished({
        runId: postRun.id,
        spaceId: input.connection.space_id,
        status: "succeeded",
        agentRunId: agentRun.id,
        outputArtifactIds: materialized.artifactIds,
        outputProposalIds: materialized.proposalIds,
        outputJobIds: materialized.jobIds,
        retrievalContext: retrievalContext as unknown as Record<string, unknown>,
        itemDecisions: result.item_decisions as unknown as Record<string, unknown>[],
        summary: excerptHead([
          materialized.unqueuedItemCount ? `Could not queue deep analysis for ${materialized.unqueuedItemCount} item(s).` : null,
          unavailablePdfs.size ? unavailablePdfNote(unavailablePdfs) : null,
          resultSummary(result),
          trimmedItemCount > 0
            ? `${trimmedItemCount} item(s) did not fit this run's prompt budget and were left for a follow-up batch.`
            : null,
        ].filter(Boolean).join("\n"), 1000),
      });
    } catch (error) {
      if (error instanceof BoundSourceRuleChangedError) {
        return repo.markRunFinished({
          runId: postRun.id,
          spaceId: input.connection.space_id,
          status: "skipped",
          summary: error.message,
        });
      }
      const failed = await repo.markRunFinished({
        runId: postRun.id,
        spaceId: input.connection.space_id,
        status: "failed",
        retrievalContext: retrievalContext as unknown as Record<string, unknown>,
        summary: "Post-processing failed.",
        errorJson: {
          error_message: error instanceof Error ? error.message : String(error),
          retryable: isTransientPostProcessingError(error),
          ...(agentOutputPreview ? { agent_output_preview: agentOutputPreview } : {}),
        },
      });
      if (isTransientPostProcessingError(error)) throw error;
      return failed;
    }
  }

  /**
   * The text of every input that currently is a saved PDF, prepared from its saved file before the Run's input is
   * frozen. What could not be prepared is returned with its reason: the Run then has no text for it, never an older one.
   */
  private async preparePdfTexts(identity: SpaceUserIdentity, itemIds: string[]): Promise<Map<string, string>> {
    const unavailable = new Map<string, string>();
    for (const itemId of itemIds) {
      try {
        await ensureCurrentPdfText(this.db, this.config, { identity, itemId, source: "source_post_processing" });
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode >= 500) throw error;
        unavailable.set(itemId, error instanceof PdfTextUnavailable ? error.reason : error.message);
      }
    }
    return unavailable;
  }

  private async prefilterCandidateBatch(input: {
    connection: SourceConnectionRow;
    projectId: string | null;
    actorUserId: string;
    actions: SourcePostProcessingActions;
    inputConfig: SourcePostProcessingInputConfig;
    batch: SourcePostProcessingInputBatch;
    summaryGoal: string | null;
  }): Promise<CandidatePrefilterResult> {
    const config = input.inputConfig.candidate_prefilter;
    if (!config.enabled || !isRelevanceScreeningEnabled(input.actions, input.inputConfig)) {
      return { promptBatch: input.batch, syntheticDecisions: [], metadata: null };
    }
    if (input.batch.items.length <= config.max_candidates) {
      return {
        promptBatch: input.batch,
        syntheticDecisions: [],
        metadata: {
          enabled: true,
          skipped_reason: "batch_within_candidate_limit",
          max_candidates: config.max_candidates,
          mode: config.mode,
        },
      };
    }

    const pinned: SourcePostProcessingRetrievalContextRef[] = [];
    if (input.projectId) {
      try {
        const project = await this.loadPinnedProjectContext(input.connection.space_id, input.projectId);
        if (project) pinned.push(project.ref);
      } catch {
        // Prefilter falls back through the retrieval query without pinned context.
      }
    }
    const query = buildRetrievalContextQuery(input.connection, input.inputConfig, input.summaryGoal, pinned);
    if (!query) {
      return {
        promptBatch: input.batch,
        syntheticDecisions: [],
        metadata: {
          enabled: true,
          skipped_reason: "empty_query",
          max_candidates: config.max_candidates,
          mode: config.mode,
        },
      };
    }

    try {
      const scored = rankCurrentBatchCandidates(input.batch, query);
      const ranked = scored
        .filter((item) => item.score > 0)
        .filter((item) => config.min_score === undefined || item.score >= config.min_score)
        .slice(0, config.max_candidates);
      if (ranked.length === 0) {
        return {
          promptBatch: input.batch,
          syntheticDecisions: [],
          metadata: {
            enabled: true,
            query,
            mode: config.mode,
            scoring: "batch_local_lexical",
            max_candidates: config.max_candidates,
            fallback_reason: "no_current_batch_matches",
          },
        };
      }

      const scores = new Map(scored.map((item) => [item.object_id, item.score]));
      const candidateIds = new Set(ranked.map((item) => item.object_id));
      const promptItems = input.batch.items.filter((item) => candidateIds.has(item.id));
      if (promptItems.length === input.batch.items.length) {
        return {
          promptBatch: input.batch,
          syntheticDecisions: [],
          metadata: {
            enabled: true,
            query,
            mode: config.mode,
            scoring: "batch_local_lexical",
            max_candidates: config.max_candidates,
            selected_item_count: promptItems.length,
            filtered_item_count: 0,
          },
        };
      }
      const promptIds = new Set(promptItems.map((item) => item.id));
      const promptBatch: SourcePostProcessingInputBatch = {
        items: promptItems,
        evidence: input.batch.evidence.filter((row) => !row.source_item_id || promptIds.has(row.source_item_id)),
        cursorBefore: input.batch.cursorBefore,
        cursorAfter: input.batch.cursorAfter,
      };
      const syntheticDecisions: SourcePostProcessingItemDecision[] = input.batch.items
        .filter((item) => !promptIds.has(item.id))
        .map((item) => ({
          source_item_id: item.id,
          relevance: "maybe",
          confidence: 0.2,
          reason: "Not sent to the LLM in this pass because the candidate prefilter ranked other current-batch items higher. Left as maybe for review instead of automatically ignoring it.",
          matched_context_refs: [{
            stage: "candidate_prefilter",
            outcome: "filtered_out_before_llm",
            query,
            score: scores.get(item.id) ?? null,
          }],
        }));
      return {
        promptBatch,
        syntheticDecisions,
        metadata: {
          enabled: true,
          query,
          mode: config.mode,
          scoring: "batch_local_lexical",
          max_candidates: config.max_candidates,
          min_score: config.min_score ?? null,
          selected_item_count: promptItems.length,
          filtered_item_count: syntheticDecisions.length,
        },
      };
    } catch (error) {
      return {
        promptBatch: input.batch,
        syntheticDecisions: [],
        metadata: {
          enabled: true,
          mode: config.mode,
          max_candidates: config.max_candidates,
          fallback_reason: errorMessage(error),
        },
      };
    }
  }

  /**
   * The model the rule's agent runs on, which decides how much prompt one
   * screening batch may spend. Null when the agent has no pinned model — the
   * caller then falls back to the conservative floor.
   */
  private async agentModelName(spaceId: string, agentId: string): Promise<string | null> {
    const result = await this.db.query<{ model_name: string | null }>(
      `SELECT profile.model_name
         FROM agent_runtime_profiles profile
        WHERE profile.space_id = $1 AND profile.agent_id = $2
          AND profile.enabled = true AND profile.is_default = true
        ORDER BY profile.created_at ASC, profile.id ASC
        LIMIT 1`,
      [spaceId, agentId],
    );
    const model = result.rows[0]?.model_name;
    return typeof model === "string" && model.trim() ? model.trim() : null;
  }

  private async createAndExecuteAgentRun(input: {
    spaceId: string;
    userId: string;
    agentId: string;
    projectId: string | null;
    prompt: string;
    triggerType: SourcePostProcessingTriggerType;
    instruction: string;
    runtimeProfileId: string | null;
    structuredOutputContract: typeof SOURCE_POST_PROCESSING_OUTPUT_CONTRACT | null;
    postProcessingRunId: string;
    retrievalContext: SourcePostProcessingRetrievalContextSnapshot;
    frozenInputs: SourcePostProcessingRunInputs;
    monitoringOperationId?: string;
    boundRule?: { projectId: string | null; ruleId: string; channelId: string; fingerprint?: string };
    executionTimeoutMs?: number;
  }): Promise<RunRecord> {
    const pool = this.requirePool();
    await refreshSourcePostProcessingAgentPrompt(pool, input.spaceId, input.agentId);
    const run = await withQueryableTransaction(pool, async db => {
      const sourceRuns = new PgSourcePostProcessingRepository(db);
      if (input.boundRule) {
        await sourceRuns.lockActiveBoundRule(input.spaceId, input.boundRule.projectId, input.boundRule.ruleId, input.boundRule.channelId, input.boundRule.fingerprint);
      }
      const queued = await new PgRunRepository(db).createQueuedRun({
        execution_kind: "agent",
        space_id: input.spaceId,
        user_id: input.userId,
        agent_id: input.agentId,
        project_id: input.projectId,
        project_folder_id: null,
        prompt: input.prompt,
        instruction: input.instruction,
        // Source post-processing is a Sources-owned job, not a user Automation.
        // The rule was configured by the user before this unattended job runs;
        // preserve that authorization in the immutable run contract so the
        // runtime credential gate does not ask for a second approval.
        trigger_origin: input.triggerType === "manual" ? "manual" : "job",
        run_type: "agent",
        mode: "live",
        runtime_profile_id: input.runtimeProfileId,
        contract_snapshot: {
          source: { kind: "direct", id: input.monitoringOperationId ?? input.postProcessingRunId },
          ...(input.monitoringOperationId ? {budget_sources:[{source:{kind:"direct",id:input.monitoringOperationId},max_attempts:1,max_duration_seconds:1800}]}:{}),
          project_id: input.projectId,
          ...(input.structuredOutputContract ? { structured_output_json: input.structuredOutputContract } : {}),
          policy_context_json: createManagedExecutionPolicy(
            "source_post_processing",
            input.triggerType !== "manual",
          ),
          source_post_processing_inputs_json: input.frozenInputs,
        },
      });
      await sourceRuns.updateRunAgentRunId(
        input.spaceId,
        input.postProcessingRunId,
        queued.id,
        input.retrievalContext as unknown as Record<string, unknown>,
      );
      return queued;
    });
    const repository = new PgRunRepository(pool);
    const orchestration = new RunOrchestrationService(this.config, repository, {
      materializer: RunMaterializationService.fromConfig(this.config),
      workspaceManager: PgRunSandboxManager.fromConfig(this.config),
      codePatchCollector: PgCodePatchCollector.fromConfig(this.config),
      verificationEngine: PgVerificationEngine.fromConfig(this.config),
      processRegistry: sharedCliProcessRegistry,
    });
    await orchestration.executeRun({
      run_id: run.id,
      space_id: input.spaceId,
      ...sourcePostProcessingExecutionRequest(input.postProcessingRunId, input.executionTimeoutMs),
      prompt: sourcePostProcessingRuntimePrompt(input.instruction),
      // The runtime prompt is the rendered batch; the rule's goal is the query.
      retrieval_intent: input.prompt,
    });
    const finished = await repository.getRun(input.spaceId, run.id);
    if (!finished) throw new Error("Agent run disappeared after execution");
    return finished;
  }

  private async enqueueDeepAnalysisFollowUp(input: {
    spaceId: string;
    sourceChannelId: string;
    ruleId: string;
    itemIds: string[];
    sourceRunId: string;
    userId: string | null;
    triggerType: SourcePostProcessingTriggerType;
    fingerprint: string;
  }): Promise<{ id: string }> {
    if (input.itemIds.length === 0) throw new HttpError(422, "Deep analysis follow-up requires source items");
    const job = await new PgJobQueueRepository(this.db).enqueue({
      job_type: SOURCE_POST_PROCESSING_EVENT_JOB_TYPE,
      payload: {
        phase: "deep_analysis",
        trigger_type: input.triggerType,
        source_channel_id: input.sourceChannelId,
        rule_id: input.ruleId,
        source_item_ids: input.itemIds,
        source_post_processing_run_id: input.sourceRunId,
        expected_rule_fingerprint: input.fingerprint,
      },
      space_id: input.spaceId,
      user_id: input.userId,
    });
    return { id: job.id };
  }

  /**
   * A person running post-processing by hand spends as them. A rule firing on
   * its schedule or on new items spends on that rule, re-read at spend time:
   * paused, archived, or its creator no longer a member, it spends nothing.
   */
  private retrievalContextSpend(input: {
    rule: SourcePostProcessingRuleRow | null;
    triggerType: SourcePostProcessingTriggerType;
    actorUserId: string;
    sourceChannelId: string;
    expectedRuleFingerprint?: string;
    expectedBoundProjectId?: string | null;
  }): CredentialSpendBasis {
    if (input.triggerType === "manual") return { kind: "person", user_id: input.actorUserId };
    const rule = input.rule;
    if (!rule) throw new Error("An unattended post-processing batch must come from a rule.");
    return {
      kind: "setup",
      setup: "source_post_processing",
      record_id: rule.id,
      user_id: input.actorUserId,
      still_authorized: async () => {
        const current = await new PgSourcePostProcessingRepository(this.db).getRule(rule.space_id, rule.id);
        if (!current || current.status !== "active" || current.source_channel_id !== input.sourceChannelId) return false;
        const expected = input.expectedRuleFingerprint;
        if (expected && sourceRuleExecutionFingerprint(current) !== expected) return false;
        if (input.expectedBoundProjectId !== undefined && current.project_id !== input.expectedBoundProjectId) return false;
        if (current.project_id && (expected || input.expectedBoundProjectId !== undefined)) {
          const activeProject = await this.db.query(
            "SELECT 1 FROM projects WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL AND status='active'",
            [rule.space_id, current.project_id],
          );
          if (activeProject.rows.length === 0) return false;
        }
        return (await loadViewerSpaceRole(this.db, rule.space_id, input.actorUserId)) !== null;
      },
    };
  }

  private async buildRetrievalContext(input: {
    connection: SourceConnectionRow;
    projectId: string | null;
    actorUserId: string;
    agentId: string;
    runtimeProfileId: string | null;
    inputConfig: SourcePostProcessingInputConfig;
    batch: SourcePostProcessingInputBatch;
    summaryGoal: string | null;
    spend: CredentialSpendBasis;
  }): Promise<SourcePostProcessingRetrievalContextSnapshot> {
    const config = input.inputConfig.retrieval_context;
    if (!config.enabled) return disabledRetrievalContext(config.domains);
    if (config.domains.includes("project") && !input.projectId) {
      throw new HttpError(422, "Project retrieval context requires a project on this post-processing rule.");
    }

    const currentRefs = new Set<string>([
      ...input.batch.items.map((item) => refKey("source_item", item.id)),
      ...input.batch.evidence.map((row) => refKey("extracted_evidence", row.id)),
    ]);
    const pinned: SourcePostProcessingRetrievalContextRef[] = [];
    const items: SourcePostProcessingRetrievalContextRef[] = [];
    const errors: SourcePostProcessingRetrievalContextSnapshot["errors"] = [];
    const bindings = new Map<string, SourcePostProcessingProjectSummaryBinding>();

    // A Project summary restates what its version cites: it enters the
    // instruction (and this run's record) only while that version's whole
    // Source lineage (every connection, directly or through a cited Note,
    // Memory entry or Artifact, and every Note on the way) reaches the
    // person, this Agent and the model it is sent to; a version whose lineage
    // cannot be verified (`null` binding) is left out. Judged before its text
    // can shape the search query.
    const recipient = {
      viewerUserId: input.actorUserId,
      agentId: input.agentId,
      destination: () => resolveAgentPromptEgressDestination(
        this.db, input.connection.space_id, input.agentId, input.runtimeProfileId ?? undefined),
    };
    const summaryReleased = async (binding: SourcePostProcessingProjectSummaryBinding | null): Promise<boolean> => {
      if (!binding) return false;
      const [verdict] = await lineagesRelease(this.db, input.connection.space_id,
        [{ connections: binding.source_connection_ids, notes: binding.source_note_ids }], recipient);
      return verdict === null;
    };
    if (input.projectId) {
      try {
        const project = await this.loadPinnedProjectContext(input.connection.space_id, input.projectId);
        if (project?.binding && await summaryReleased(project.binding)) {
          pinned.push(project.ref);
          bindings.set(project.binding.project_id, project.binding);
        }
      } catch (error) {
        errors.push({ domain: "project", message: errorMessage(error) });
      }
    }

    const query = buildRetrievalContextQuery(input.connection, input.inputConfig, input.summaryGoal, pinned);
    if (!query) {
      return {
        enabled: true,
        query: null,
        domains: config.domains,
        pinned,
        items,
        ...(errors.length ? { errors } : {}),
        ...(bindings.size ? { project_summary_bindings: [...bindings.values()] } : {}),
      };
    }
    const settings = await readSpaceRetrievalSettings(this.db, input.connection.space_id);
    const store = resolveProviderCommandStore(this.config);
    const egressPolicy = { externalEgressEnabled: settings.externalEgressEnabled };

    for (const domain of config.domains) {
      const domainConfig = retrievalContextDomainConfig(domain);
      try {
        const search = new RetrievalSearchService(this.db, domainConfig.registry, {
          egressPolicy,
          queryEmbedder: new ProviderQueryEmbedder(
            store,
            input.spend,
            null,
            undefined,
            settings.embeddingDimensions,
            egressPolicy,
          ),
          reranker: settings.rerankEnabled && config.mode === "hybrid_rerank"
            ? new ProviderReranker(store, {
                spend: input.spend,
                databaseUrl: this.config.databaseUrl,
                surface: domainConfig.surface,
                egressPolicy,
              })
            : undefined,
        });
        const response = await search.search({
          spaceId: input.connection.space_id,
          viewerUserId: input.actorUserId,
          objectTypes: domainConfig.objectTypes,
          query,
          maxResults: Math.min(50, config.max_results_per_domain + currentRefs.size),
          includeTrace: false,
          mode: config.mode,
          useCache: settings.useQueryCache,
          adaptiveReturn: false,
          rankingConfig: settings.rankingConfig,
        });
        const domainItems = response.items
          .filter((item) => !currentRefs.has(refKey(item.object_type, item.object_id)))
          .slice(0, config.max_results_per_domain)
          .map((item) => retrievalContextRef(domain, item));
        items.push(...domainItems);
      } catch (error) {
        errors.push({ domain, message: errorMessage(error) });
      }
    }

    const bound = await this.bindSearchedProjectSummaries(input.connection.space_id, items, bindings, summaryReleased);
    return {
      enabled: true,
      query,
      domains: config.domains,
      pinned,
      items: bound,
      ...(errors.length ? { errors } : {}),
      ...(bindings.size ? { project_summary_bindings: [...bindings.values()] } : {}),
    };
  }

  /**
   * Binds each searched Project summary to the publication it is delivered
   * from. The text the instruction quotes is the current publication's, read
   * in the same statement as its version and the citations whose whole
   * lineage the binding records (`summaryBindings`), so the Artifact's
   * lineage names the version actually used whatever the search index held.
   * A Project already pinned is delivered once, from its pinned read; one
   * with no publication, whose lineage cannot be verified, or whose version
   * may not reach this recipient (`released`), is left out.
   */
  private async bindSearchedProjectSummaries(
    spaceId: string,
    items: SourcePostProcessingRetrievalContextRef[],
    bindings: Map<string, SourcePostProcessingProjectSummaryBinding>,
    released: (binding: SourcePostProcessingProjectSummaryBinding) => Promise<boolean>,
  ): Promise<SourcePostProcessingRetrievalContextRef[]> {
    const pinnedProjects = new Set(bindings.keys());
    const projectIds = [...new Set(items
      .filter((item) => item.object_type === "project_public_summary" && !pinnedProjects.has(item.object_id))
      .map((item) => item.object_id))];
    const snippets = new Map<string, string | null>();
    if (projectIds.length) {
      const rows = await this.db.query<{
        project_id: string; id: string; source_draft_version: number; published_at: string; source_refs_json: unknown;
        summary_text: string | null; topics_json: unknown; highlights_json: unknown;
      }>(
        `SELECT project_id, id, source_draft_version, published_at::text AS published_at, source_refs_json,
                summary_text, topics_json, highlights_json
           FROM project_public_summary_publications
          WHERE space_id=$1 AND project_id=ANY($2::varchar[])`,
        [spaceId, projectIds],
      );
      const found = await summaryBindings(this.db, spaceId, rows.rows.map((row) => ({ ...row, publication_id: row.id })));
      for (const [index, row] of rows.rows.entries()) {
        const binding = found[index]!;
        if (!binding || !await released(binding)) continue;
        bindings.set(row.project_id, binding);
        snippets.set(row.project_id, excerptHead(joinText([
          row.summary_text,
          stringList(row.topics_json).join(", "),
          stringList(row.highlights_json).join("\n"),
        ]), 2000) || null);
      }
    }
    return items.flatMap((item) => {
      if (item.object_type !== "project_public_summary") return [item];
      if (!snippets.has(item.object_id)) return [];
      return [{ ...item, snippet: snippets.get(item.object_id)! }];
    });
  }

  /**
   * The Project's pinned context and, read in the same statement, the
   * summary version it quotes with the connections that version carries.
   */
  private async loadPinnedProjectContext(
    spaceId: string,
    projectId: string,
  ): Promise<{ ref: SourcePostProcessingRetrievalContextRef; binding: SourcePostProcessingProjectSummaryBinding | null } | null> {
    const result = await this.db.query<{
      id: string;
      name: string;
      description: string | null;
      current_focus: string | null;
      summary_text: string | null;
      topics_json: unknown;
      highlights_json: unknown;
      publication_id: string | null;
      source_draft_version: number | null;
      published_at: string | null;
      source_refs_json: unknown;
    }>(
      `SELECT p.id,
              p.name,
              p.description,
              p.current_focus,
              ps.summary_text,
              ps.topics_json,
              ps.highlights_json,
              ps.id AS publication_id,
              ps.source_draft_version,
              ps.published_at::text AS published_at,
              ps.source_refs_json
         FROM projects p
         LEFT JOIN project_public_summary_publications ps
           ON ps.space_id = p.space_id
          AND ps.project_id = p.id
        WHERE p.space_id = $1
          AND p.id = $2
          AND p.status <> 'deleted'
        LIMIT 1`,
      [spaceId, projectId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const snippet = excerptHead(joinText([
      row.description,
      row.current_focus,
      row.summary_text,
      stringList(row.topics_json).join(", "),
      stringList(row.highlights_json).join("\n"),
    ]), 2000);
    return {
      ref: {
        ref: contextRefKey("project", "project_public_summary", row.id),
        domain: "project",
        object_type: "project_public_summary",
        object_id: row.id,
        title: row.name,
        snippet: snippet || null,
      },
      // No publication quotes no summary text; otherwise that version's lineage, or `null` when it cannot be verified.
      binding: (await summaryBindings(this.db, spaceId, [{
        project_id: row.id, publication_id: row.publication_id, source_draft_version: row.source_draft_version,
        published_at: row.published_at, source_refs_json: row.publication_id === null ? [] : row.source_refs_json,
      }]))[0]!,
    };
  }

  private async materializeOutputs(input: {
    sourceChannelId: string;
    connection: SourceConnectionRow;
    rule: SourcePostProcessingRuleRow | null;
    postProcessingRunId: string;
    agentRun: RunRecord;
    actorUserId: string;
    triggerType: SourcePostProcessingTriggerType;
    items: SourceItemRow[];
    evidence: EvidenceRow[];
    /**
     * What the model was actually given (`promptBatch`, after the candidate prefilter): the outputs' batch record
     * names these, never an item or evidence the prefilter kept out of the prompt.
     */
    promptItemIds: string[];
    promptEvidenceIds: string[];
    actions: SourcePostProcessingActions;
    inputConfig: SourcePostProcessingInputConfig;
    cursorBefore: SourcePostProcessingInputBatch["cursorBefore"];
    cursorAfter: SourcePostProcessingInputBatch["cursorAfter"];
    retrievalContext: SourcePostProcessingRetrievalContextSnapshot;
    result: ParsedPostProcessingResult;
    evidenceCardPromptHash: string | null;
  }): Promise<{ artifactIds: string[]; proposalIds: string[]; jobIds: string[]; unqueuedItemCount: number }> {
    const repo = new PgSourcePostProcessingRepository(this.db);
    const artifactIds: string[] = [];
    const proposalIds: string[] = [];
    const jobIds: string[] = [];
    let unqueuedItemCount = 0;
    const itemById = new Map(input.items.map((item) => [item.id, item]));
    // Acquire overlapping batch locks in the same order before any item writes.
    // Evidence refreshes take them too: an upsert of existing Evidence follows
    // the model's candidate order, so only the sorted item locks keep it in the
    // item → snapshot → evidence order Source release closures pin.
    const contentStates = input.actions.per_item_summary || (input.rule && input.inputConfig.deep_analysis.enabled)
      || (input.actions.extract_evidence && input.result.evidence_candidates.length > 0)
      ? await repo.lockBatchContentStates(input.connection.space_id, [...itemById.keys()])
      : null;
    const projectId = input.rule?.project_id ?? input.agentRun.project_id ?? null;
    const metadata = {
      generated_by: "source_post_processing",
      processing_phase: input.inputConfig.processing_phase ?? "standard",
      source_post_processing_parent_run_id: input.inputConfig.source_post_processing_parent_run_id ?? null,
      processing_strategy: input.inputConfig.processing_strategy,
      content_source: input.inputConfig.content_source,
      source_channel_id: input.sourceChannelId,
      source_post_processing_rule_id: input.rule?.id ?? null,
      source_post_processing_run_id: input.postProcessingRunId,
      agent_id: input.agentRun.agent_id,
      agent_run_id: input.agentRun.id,
      project_id: projectId,
      input_item_ids: input.promptItemIds,
      input_evidence_ids: input.promptEvidenceIds,
      input_window: {
        type: input.inputConfig.window,
        cursor_before: input.cursorBefore,
        cursor_after: input.cursorAfter,
      },
      retrieval_context_refs: retrievalContextRefs(input.retrievalContext),
      // The Project summary versions the context quoted and their connections: the Artifact's Source lineage.
      project_summary_bindings: input.retrievalContext.project_summary_bindings ?? [],
      ...(isRelevanceScreeningEnabled(input.actions, input.inputConfig)
        ? { relevance_profile: relevanceProfileSummary(input.inputConfig.relevance_profile) }
        : {}),
    };
    if (input.actions.batch_digest) {
      const artifactId = await repo.insertArtifact({
        spaceId: input.connection.space_id,
        runId: input.agentRun.id,
        ownerUserId: input.actorUserId,
        projectId,
        artifactType: "summary",
        title: input.inputConfig.processing_phase === "deep_analysis"
          ? `${input.connection.name} deep analysis`
          : `${input.connection.name} digest`,
        content: input.result.digest_markdown,
        metadata: { ...metadata, action: "batch_digest" },
      });
      artifactIds.push(artifactId);
    }
    if (input.actions.per_item_summary) {
      for (const summary of input.result.item_summaries) {
        const item = itemById.get(summary.source_item_id);
        if (!item) continue;
        const artifactId = await repo.insertArtifact({
          spaceId: input.connection.space_id,
          runId: input.agentRun.id,
          ownerUserId: input.actorUserId,
          projectId,
          artifactType: "summary",
          title: `Summary: ${item.title}`,
          content: summary.summary_markdown,
          metadata: { ...metadata, action: "per_item_summary", source_item_id: item.id },
        });
        await repo.updateItemSummary(input.connection.space_id, item.id, artifactId);
        artifactIds.push(artifactId);
      }
      if (projectId && input.inputConfig.processing_phase === "deep_analysis" && input.result.item_summaries.length) {
        await new ProjectResearchAreaService(this.db).materializeEvidenceCardsFromDeepAnalysis({
          spaceId: input.connection.space_id,
          projectId,
          runId: input.agentRun.id,
          promptHash: input.evidenceCardPromptHash,
          summaries: input.result.item_summaries,
        });
      }
    }
    if (input.actions.extract_evidence) {
      for (const candidate of input.result.evidence_candidates) {
        const item = itemById.get(candidate.source_item_id);
        if (!item) continue;
        const evidenceId = await repo.insertEvidence({
          spaceId: input.connection.space_id,
          item,
          artifactId: artifactIds[0] ?? null,
          title: candidate.title,
          content: candidate.content_excerpt,
          createdByUserId: input.actorUserId,
          createdByAgentId: input.agentRun.agent_id,
          createdByRunId: input.agentRun.id,
          metadata: {
            ...metadata,
            action: "extract_evidence",
            source_item_id: item.id,
            confidence: candidate.confidence,
            matched_context_refs: candidate.matched_context_refs,
          },
        });
        if (projectId) {
          await repo.linkEvidenceToProject({
            spaceId: input.connection.space_id,
            evidenceId,
            projectId,
            createdByUserId: input.actorUserId,
            createdByAgentId: input.agentRun.agent_id,
            createdByRunId: input.agentRun.id,
            reason: `source_post_processing:${input.postProcessingRunId}`,
          });
        }
      }
    }
    if (input.inputConfig.deep_analysis.enabled && input.rule) {
      const rule = input.rule;
      const fingerprint = sourceRuleExecutionFingerprint(rule);
      const deepConfig = input.inputConfig.deep_analysis;
      const candidateItemIds = input.result.item_decisions
        .filter((decision) => deepConfig.trigger_relevance.includes(decision.relevance as "relevant" | "maybe"))
        .filter((decision) => decision.confidence === null || decision.confidence >= deepConfig.min_confidence)
        .map((decision) => decision.source_item_id)
        .filter((id) => itemById.has(id))
        .slice(0, deepConfig.max_candidates_per_run);
      const uniqueCandidateItemIds = [...new Set(candidateItemIds)];
      await bestEffortStep(this.db, "source_deep_analysis_followup", async () => {
        const alreadyExtracted = await repo.loadExtractedTextSnippets(input.connection.space_id, uniqueCandidateItemIds, 1, input.actorUserId);
        const requiresText = deepConfig.content_source === "require_extracted_text";
        // Preferring the text is no request to take it from a PDF, saved or yet to be fetched: such an item goes on with
        // its abstract now.
        const knownPdfs = requiresText ? new Set<string>()
          : await repo.itemsKnownPdf(input.connection.space_id, uniqueCandidateItemIds.filter((id) => !alreadyExtracted.has(id)));
        const readyItemIds = uniqueCandidateItemIds.filter((id) => alreadyExtracted.has(id) || knownPdfs.has(id));
        const missingTextIds = uniqueCandidateItemIds.filter((id) => !readyItemIds.includes(id));
        const replaced = await repo.itemsWithReplacedText(input.connection.space_id, missingTextIds);
        const savedWithoutText = missingTextIds.filter((id) => contentStates?.get(id) === "content_saved" && !replaced.has(id));
        if (requiresText && savedWithoutText.length > 0) {
          throw new HttpError(409, `Deep analysis requires extracted text, but saved documents have no usable text for source items: ${savedWithoutText.join(", ")}.`);
        }
        let followUpJobId: string | undefined;
        if (readyItemIds.length > 0) {
          const followUp = await this.enqueueDeepAnalysisFollowUp({
            spaceId: input.connection.space_id,
            sourceChannelId: input.sourceChannelId,
            ruleId: rule.id,
            itemIds: readyItemIds,
            sourceRunId: input.postProcessingRunId,
            userId: input.actorUserId,
            triggerType: input.triggerType,
            fingerprint,
          });
          followUpJobId = followUp.id;
        }
        const queued = await repo.queueFullTextExtractionWithCoverage({
          spaceId: input.connection.space_id,
          connection: input.connection,
          itemIds: missingTextIds,
          requireAll: requiresText,
          requesterUserId: input.actorUserId,
          ...(input.triggerType === "manual" ? { requestedByUserId: input.actorUserId } : {}),
          metadata: {
            source: "source_post_processing",
            ...(requiresText ? { text_requested: true } : {}),
            source_post_processing_followups: [{
              phase: "deep_analysis",
              source_post_processing_run_id: input.postProcessingRunId,
              source_post_processing_rule_id: rule.id,
              triggered_by_user_id: input.actorUserId,
              trigger_type: input.triggerType,
              content_source: deepConfig.content_source,
              expected_rule_fingerprint: fingerprint,
            }],
          },
        });
        if (followUpJobId) jobIds.push(followUpJobId);
        jobIds.push(...queued.jobIds);
        unqueuedItemCount = queued.unqueuedItemCount;
      }, (error) => {
        if (deepConfig.content_source === "require_extracted_text") throw error;
        unqueuedItemCount = uniqueCandidateItemIds.length;
      });
    }
    if (input.actions.create_proposals) {
      const proposalMarkdown = input.result.proposal_markdown ?? input.result.digest_markdown;
      const proposalId = await repo.insertProposal({
        spaceId: input.connection.space_id,
        runId: input.agentRun.id,
        agentId: input.agentRun.agent_id,
        userId: input.actorUserId,
        projectId,
        title: `${input.connection.name} post-processing proposal`,
        summary: proposalMarkdown,
        visibility: narrowestItemVisibility(input.items),
        payload: {
          operation: "create",
          proposed_content: proposalMarkdown,
          source_artifact_ids: artifactIds,
          source_refs: input.promptItemIds.map((id) => ({ type: "source_item", id })),
          metadata,
        },
      });
      proposalIds.push(proposalId);
    }
    await repo.persistItemDecisions({
      spaceId: input.connection.space_id,
      sourceChannelId: input.sourceChannelId,
      ruleId: input.rule?.id ?? null,
      runId: input.postProcessingRunId,
      projectId,
      decisions: input.result.item_decisions,
    });
    return { artifactIds, proposalIds, jobIds, unqueuedItemCount };
  }

  private async resolveAgentId(identity: SpaceUserIdentity, requestedAgentId: string | null): Promise<string> {
    if (requestedAgentId) {
      await this.assertAgentUsable(identity, requestedAgentId);
      return requestedAgentId;
    }
    const pool = this.commandAgents ? null : this.requirePool();
    const agent = this.commandAgents
      ? await ensureSourcePostProcessingAgent(this.db,identity.spaceId,this.commandAgents)
      : await withQueryableTransaction(pool!,db=>ensureSourcePostProcessingAgent(db,identity.spaceId,new PgAgentRepository(pool!)));
    return agent.id;
  }

  /** A rule runs its Agent on its author's behalf, so the author must be able to read it. */
  private async assertAgentUsable(identity: SpaceUserIdentity, agentId: string): Promise<void> {
    const row = await this.db.query<{ id: string }>(
      `SELECT id FROM agents WHERE space_id = $1 AND id = $2 AND status = 'active' LIMIT 1`,
      [identity.spaceId, agentId],
    );
    if (!row.rows[0] || !(await canReadAgent(this.db, identity, agentId))) {
      throw new HttpError(404, "Agent not found or inactive");
    }
  }

  private async requireConnection(spaceId: string, connectionId: string): Promise<SourceConnectionRow> {
    const connection = await new PgSourcePostProcessingRepository(this.db).getConnection(spaceId, connectionId);
    if (!connection) throw new HttpError(404, "Source connection not found");
    return connection;
  }

  /** A channel's rules, runs and briefings are read under its connection's read decision. */
  private async requireReadableConnection(identity: SpaceUserIdentity, channelId: string): Promise<SourceConnectionRow> {
    const connection = await this.requireConnection(identity.spaceId, channelId);
    await assertSourceConnectionReadable(this.db, identity, connection.id);
    return connection;
  }

  /**
   * Writing a channel's rules takes authority over its connection, or the Source owner's offer for processing rules to
   * the Source's own Project (ADR 0039 §2; `outside` when it does not cover this rule). A rule under the offer is
   * Project work: it names that Project.
   */
  private async requireRuleAuthority(identity: SpaceUserIdentity, channelId: string, input: {
    ruleId: string | null; projectId: string | null; actions: SourcePostProcessingActions; approvedRequestId?: string | null;
  }): Promise<{ connection: SourceConnectionRow; authority: SourceWorkAuthority }> {
    const connection = await this.requireConnection(identity.spaceId, channelId);
    const authority = await sourceWorkAuthority(this.db, identity, { channelId, projectId: input.projectId, purpose: "processing_rule", subjectId: input.ruleId,
      outputs: ruleOutputs(input.actions), approvedRequestId: input.approvedRequestId ?? null });
    if (authority.basis !== "manager" && input.projectId !== authority.target.projectId)
      throw new HttpError(403, "A rule on another member's Source is work for the Source's own Project: name that Project.", { code: "source_grant_required" });
    if(connection.project_id)await assertProjectWriter(this.db,identity.spaceId,connection.project_id,identity.userId);
    return { connection, authority };
  }

  /** Running a rule now as `identity`: its Source's manager, or covered by the owner's offer the rule is under. */
  private async requireRuleRun(identity: SpaceUserIdentity, channelId: string, rule: SourcePostProcessingRuleRow): Promise<void> {
    const connection = await this.requireConnection(identity.spaceId, channelId);
    await admitSourceWorkRun(this.db, identity, { channelId, projectId: rule.project_id, purpose: "processing_rule", subjectId: rule.id, outputs: ruleOutputs(normalizeActions(rule.actions_json)) });
    if(connection.project_id)await assertProjectWriter(this.db,identity.spaceId,connection.project_id,identity.userId);
  }

  /**
   * Whether this run of a rule may read its Source now (ADR 0039 §1–2), for `actorUserId` — the rule's responsible person
   * for an unattended run, the person who started a manual one (already admitted for themselves by `requireRuleRun`):
   *
   * - A manager of the Source runs it on their own authority; a Project rule also needs them still a writer of it.
   * - Otherwise the rule's use of the owner's offer must still be admitted (`checkGrantedRun`: live, unexpired, its
   *   person still covered and a writer, the Source unchanged), and an unattended run must be for the very person that
   *   use names — never for an earlier one. It then takes one of the offer's daily runs.
   *
   * Refused, the use ends (when it was the offer's refusal) and the rule is paused; the reason is returned for a skipped
   * run. With the day's runs used up it skips this run only.
   */
  private async grantedRuleRefusal(rule: SourcePostProcessingRuleRow, actorUserId: string, manual: boolean): Promise<string | null> {
    return withQueryableTransaction(this.db, async (tx) => {
      const pause = async (why: string) => {
        await tx.query(`UPDATE source_post_processing_rules SET status='paused',updated_at=now() WHERE id=$1 AND space_id=$2 AND status='active'`, [rule.id, rule.space_id]);
        return why;
      };
      const actor = { spaceId: rule.space_id, userId: actorUserId };
      const connection = await new PgSourcePostProcessingRepository(tx).getConnection(rule.space_id, rule.source_channel_id);
      const manages = !!connection && await assertSourceConnectionManageable(tx, actor, connection.id).then(() => true, (error: unknown) => {
        if (error instanceof HttpError && [403, 404].includes(error.statusCode)) return false;
        throw error;
      });
      if (manages) {
        if (rule.project_id && !await canWriteProject(tx, rule.space_id, rule.project_id, actorUserId))
          return pause("The person this rule runs for no longer edits its Project; it is paused and read nothing. A writer of the Project can resume it.");
        return null;
      }
      const admission = await checkGrantedRun(tx, "source_processing_rule", rule.id);
      if (!admission.ok) return pause(`The Source owner's offer to this Project no longer covers this rule (${admission.code}); it is paused and read nothing.`);
      if (!admission.use || (!manual && admission.use.responsible_user_id !== actorUserId))
        return pause("The person this rule runs for no longer manages its Source nor holds the owner's offer for it; it is paused and read nothing. A covered writer of the Project can resume it.");
      const reserved = await reserveGrantedRun(tx, admission.use);
      if (!reserved.ok) return `The Source owner's daily runs for this Project are used up; this run read nothing (next window ${reserved.retryAt.toISOString()}).`;
      await recordGrantedRunStarted(tx, admission.use);
      return null;
    });
  }

  /**
   * The item a decision is about, for a review action that republishes its
   * content — `extract_evidence` writes it into Evidence, `create_proposal`
   * writes it into a Proposal body. Both hand the text to readers the item's
   * own gate never admitted, so the read is the viewer's and it demands full
   * access: a person who may only see this item's summary may not turn its
   * excerpt into a shared Proposal.
   */
  private async loadDecisionItem(identity: SpaceUserIdentity, itemId: string): Promise<SourceItemRow | null> {
    const result = await this.db.query<SourceItemRow>(
      `SELECT ${itemColumnsForAlias("si")}
         FROM source_items si
        WHERE si.space_id = $1 AND si.id = $2 AND si.deleted_at IS NULL
          AND ${sourceItemFullContentReadClause("si", "$3")}
        LIMIT 1`,
      [identity.spaceId, itemId, identity.userId],
    );
    return result.rows[0] ?? null;
  }

  private async enforceSourceTargets(
    connection: SourceConnectionRow,
    actions: SourcePostProcessingActions,
  ): Promise<void> {
    const governance = normalizeSourceConnectionReadGovernance(connection);
    if (actions.batch_digest || actions.per_item_summary || actions.extract_evidence) {
      enforceSourceDerivedImportTarget(governance.policy, "source_artifact");
    }
    if (actions.create_proposals) {
      enforceSourceDerivedImportTarget(governance.policy, "knowledge");
    }
  }


  private validateInputContextBinding(
    projectId: string | null,
    inputConfig: SourcePostProcessingInputConfig,
    actions: SourcePostProcessingActions,
  ): void {
    validateSourcePostProcessingInputContextBinding(projectId, inputConfig, actions);
  }

  private assertActions(actions: SourcePostProcessingActions): void {
    if (
      !actions.batch_digest &&
      !actions.per_item_summary &&
      !actions.extract_evidence &&
      !actions.create_proposals &&
      !actions.mark_items
    ) {
      throw new SourceProcessingInputError(422, "At least one post-processing action is required");
    }
  }

  private async resolveOneOffSourceConnection(
    spaceId: string,
    itemIds: string[],
    evidenceIds: string[],
    viewerUserId: string,
  ): Promise<string> {
    const itemRows = itemIds.length
      ? await this.db.query<{ connection_id: string | null }>(
          `SELECT connection_id FROM source_items
            WHERE space_id = $1 AND id::text = ANY($2::text[]) AND deleted_at IS NULL
              AND ${contentReadSql("source_item", "source_items", "$3")}`,
          [spaceId, itemIds, viewerUserId],
        )
      : { rows: [] };
    const evidenceRows = evidenceIds.length
      ? await this.db.query<{ connection_id: string | null }>(
          `SELECT ii.connection_id
             FROM extracted_evidence ee
             LEFT JOIN source_items ii
               ON ii.space_id = ee.space_id
              AND ii.id = ee.source_item_id
            WHERE ee.space_id = $1
              AND ee.id::text = ANY($2::text[])
              AND ee.deleted_at IS NULL
              AND ${contentReadSql("extracted_evidence", "ee", "$3")}
              AND (ii.id IS NULL OR ${contentReadSql("source_item", "ii", "$3")})`,
          [spaceId, evidenceIds, viewerUserId],
        )
      : { rows: [] };
    const ids = [...itemRows.rows, ...evidenceRows.rows]
      .map((row) => row.connection_id)
      .filter((id): id is string => Boolean(id));
    const unique = [...new Set(ids)];
    if (unique.length !== 1) {
      throw new SourceProcessingInputError(422, "One-off source post-processing requires inputs from exactly one source");
    }
    // Inputs name their Source connection; processing runs on one of its Monitors
    // (channels): the one the inputs were delivered through, or its only active one.
    const channels = (await this.db.query<{ id: string }>(
      `SELECT DISTINCT ch.id FROM source_channels ch
        WHERE ch.space_id = $1 AND ch.source_connection_id = $2 AND ch.status <> 'archived'
          AND (EXISTS (SELECT 1 FROM source_channel_item_links l
                        WHERE l.space_id = ch.space_id AND l.source_channel_id = ch.id AND l.status = 'active'
                          AND (l.source_item_id::text = ANY($3::text[])
                               OR l.source_item_id IN (SELECT ee.source_item_id FROM extracted_evidence ee WHERE ee.space_id = $1 AND ee.id::text = ANY($4::text[]))))
               OR (SELECT count(*) FROM source_channels o WHERE o.space_id = $1 AND o.source_connection_id = $2 AND o.status <> 'archived') = 1)`,
      [spaceId, unique[0], itemIds, evidenceIds],
    )).rows;
    if (channels.length !== 1) {
      throw new SourceProcessingInputError(422, "One-off source post-processing requires inputs from exactly one source");
    }
    return channels[0]!.id;
  }

  private requirePool(): Pool {
    if (!this.config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return getDbPool(this.config.databaseUrl);
  }
}

export function validateSourcePostProcessingInputContextBinding(
  projectId: string | null,
  inputConfig: SourcePostProcessingInputConfig,
  actions: SourcePostProcessingActions,
): void {
  if (inputConfig.retrieval_context.enabled && inputConfig.retrieval_context.domains.includes("project") && !projectId) {
    throw new SourceProcessingInputError(422, "Project context requires selecting a project for this post-processing rule.");
  }
  if (!projectId && isRelevanceScreeningEnabled(actions, inputConfig) && inputConfig.relevance_profile?.enabled !== true) {
    throw new SourceProcessingInputError(
      422,
      "Relevance screening without a project requires a source-level relevance profile.",
    );
  }
}

export function sourcePostProcessingExecutionRequest(postProcessingRunId: string, timeoutMs?: number): {
  worker_id: string;
  job_id: null;
  command_source: "internal";
  timeout_ms?: number;
} {
  return {
    worker_id: `source_post_processing:${postProcessingRunId}`,
    job_id: null,
    command_source: "internal",
    ...(timeoutMs && timeoutMs > 0 ? { timeout_ms: timeoutMs } : {}),
  };
}

function sourcePostProcessingRuntimePrompt(instruction: string): string {
  return instruction;
}

async function ensureSourcePostProcessingAgent(pool: Queryable, spaceId: string, agents: SourceManagedAgentWriter): Promise<{ id: string }> {
  const existing = await pool.query<{ id: string }>(
    `SELECT id
       FROM agents
      WHERE space_id = $1
        AND agent_kind = 'system_source_post_processor'
        AND status = 'active'
      ORDER BY created_at ASC
      LIMIT 1`,
    [spaceId],
  );
  if (existing.rows[0]) {
    await refreshManagedPrompt(pool,agents,spaceId,existing.rows[0].id);
    return existing.rows[0];
  }
  const created = await agents.createInTransaction(pool,{
    spaceId,
    userId: await firstSpaceUserId(pool, spaceId),
    name: "Source post-processing",
    description: "System-managed reusable agent for source summaries and post-processing.",
    visibility: "space_shared",
    systemPrompt: sourcePostProcessingAgentSystemPrompt(),
  });
  await pool.query(
    `UPDATE agents
        SET owner_user_id = NULL,
            agent_kind = 'system_source_post_processor',
            updated_at = $3
      WHERE space_id = $1 AND id = $2`,
    [spaceId, created.id, new Date().toISOString()],
  );
  return { id: created.id };
}

export async function refreshSourcePostProcessingAgentPrompt(
  pool: Pool,
  spaceId: string,
  agentId: string,
): Promise<void> {
  await withQueryableTransaction(pool,db=>refreshManagedPrompt(db,new PgAgentRepository(pool),spaceId,agentId));
}
async function refreshManagedPrompt(pool:Queryable,agents:SourceManagedAgentWriter,spaceId:string,agentId:string){
  const managed = await pool.query<{ agent_kind: string }>(
    `SELECT agent_kind
       FROM agents
      WHERE space_id = $1 AND id = $2 AND status = 'active'
      LIMIT 1`,
    [spaceId, agentId],
  );
  if (managed.rows[0]?.agent_kind !== "system_source_post_processor") return;
  await agents.publishSystemManagedPromptInTransaction(pool,{
    spaceId,
    agentId,
    agentKind: "system_source_post_processor",
    systemPrompt: sourcePostProcessingAgentSystemPrompt(),
  });
}

function sourcePostProcessingAgentSystemPrompt(): string {
  return [
    "You are the system-managed Source post-processing agent.",
    "You analyze newly captured source material and return structured results for server-side materialization.",
    "Your final response must be exactly one valid JSON object matching schema source_post_processing.result.v1.",
    "Do not output prose, Markdown fences, or explanations outside the JSON object.",
    "Markdown content is allowed only inside JSON string fields such as digest_markdown, summary_markdown, content_excerpt, and proposal_markdown.",
    "Do not claim to have read content that is not present in the provided source items, evidence, retrieval context, or extracted text snippets.",
  ].join("\n");
}

async function firstSpaceUserId(pool: Queryable, spaceId: string): Promise<string> {
  const membership = await pool.query<{ user_id: string }>(
    `SELECT user_id
       FROM space_memberships
      WHERE space_id = $1 AND status = 'active'
      ORDER BY created_at ASC
      LIMIT 1`,
    [spaceId],
  );
  const userId = membership.rows[0]?.user_id;
  if (userId) return userId;
  const user = await pool.query<{ id: string }>(
    `SELECT id FROM users WHERE status = 'active' ORDER BY created_at ASC LIMIT 1`,
  );
  const fallback = user.rows[0]?.id;
  if (!fallback) throw new HttpError(409, "Cannot create default source post-processing agent without an active user");
  return fallback;
}

function promptForActions(actions: SourcePostProcessingActions): string {
  if (actions.per_item_summary && !actions.batch_digest) return "Summarize each source item.";
  if (actions.extract_evidence) return "Summarize this source material and highlight citable evidence.";
  return "Create a concise digest for these source items.";
}

function defaultRuleName(triggerType: SourcePostProcessingTriggerType, actions: SourcePostProcessingActions): string {
  const action = actions.per_item_summary
    ? "Item summaries"
    : actions.extract_evidence
      ? "Evidence extraction"
      : "Source digest";
  return `${action} (${triggerType})`;
}

function relevanceProfileSummary(profile: SourcePostProcessingRelevanceProfile | undefined): Record<string, unknown> {
  return {
    objective: profile?.objective ?? null,
    include_criteria_count: profile?.include_criteria.length ?? 0,
    exclude_criteria_count: profile?.exclude_criteria.length ?? 0,
  };
}

function mergeSyntheticItemDecisions(
  parsed: SourcePostProcessingItemDecision[],
  synthetic: SourcePostProcessingItemDecision[],
): SourcePostProcessingItemDecision[] {
  if (!synthetic.length) return parsed;
  const seen = new Set(parsed.map((decision) => decision.source_item_id));
  return [
    ...parsed,
    ...synthetic.filter((decision) => !seen.has(decision.source_item_id)),
  ];
}

function rankCurrentBatchCandidates(
  batch: SourcePostProcessingInputBatch,
  query: string,
): Array<{ object_id: string; score: number }> {
  const terms = tokenizeForCandidateRank(query);
  if (terms.length === 0) return [];
  const evidenceByItem = new Map<string, string[]>();
  for (const row of batch.evidence) {
    if (!row.source_item_id) continue;
    const current = evidenceByItem.get(row.source_item_id) ?? [];
    current.push(joinText([row.title, row.content_excerpt, boundedJsonChars(row.metadata_json, 600)]));
    evidenceByItem.set(row.source_item_id, current);
  }
  let maxScore = 0;
  const rawScores = batch.items.map((item, index) => {
    const metadata = boundedJsonChars(item.metadata_json, 1_200);
    const score =
      scoreText(item.title, terms) * 5 +
      scoreText(item.excerpt, terms) * 3 +
      scoreText(joinText([item.author, item.source_domain, item.source_uri, metadata]), terms) +
      scoreText((evidenceByItem.get(item.id) ?? []).join("\n"), terms) * 2;
    maxScore = Math.max(maxScore, score);
    return { object_id: item.id, rawScore: score, index };
  });
  if (maxScore <= 0) return rawScores.map((item) => ({ object_id: item.object_id, score: 0 }));
  return rawScores
    .map((item) => ({ object_id: item.object_id, score: item.rawScore / maxScore, index: item.index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ object_id, score }) => ({ object_id, score }));
}

function tokenizeForCandidateRank(value: string): string[] {
  const stopwords = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "into",
    "about",
    "paper",
    "papers",
    "research",
    "source",
    "digest",
    "summary",
    "find",
    "relevant",
  ]);
  const tokens = value
    .toLowerCase()
    .split(/[^a-z0-9_+#.-]+/u)
    .map((item) => item.trim())
    .filter((item) => item.length >= 3 && !stopwords.has(item));
  return [...new Set(tokens)].slice(0, 80);
}

function scoreText(value: string | null | undefined, terms: string[]): number {
  if (!value) return 0;
  const text = value.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (!text.includes(term)) continue;
    score += term.length > 5 ? 2 : 1;
    const occurrences = text.split(term).length - 1;
    if (occurrences > 1) score += Math.min(3, occurrences - 1) * 0.5;
  }
  return score;
}

function deepAnalysisInputConfig(
  inputConfig: SourcePostProcessingInputConfig,
  sourceRunId: string | null,
): SourcePostProcessingInputConfig {
  const contentSource = inputConfig.deep_analysis.content_source === "require_extracted_text"
    ? "require_extracted_text_for_candidates"
    : "prefer_extracted_text_for_candidates";
  const sourceLine = sourceRunId ? `Follow-up to screening run ${sourceRunId}.` : "Follow-up to a screening run.";
  return {
    ...inputConfig,
    window: "explicit",
    item_limit: inputConfig.deep_analysis.max_candidates_per_run,
    processing_strategy: "screen_extract_digest",
    content_source: contentSource,
    processing_phase: "deep_analysis",
    source_post_processing_parent_run_id: sourceRunId,
    include_evidence: true,
    candidate_prefilter: {
      ...inputConfig.candidate_prefilter,
      enabled: false,
    },
    deep_analysis: {
      ...inputConfig.deep_analysis,
      enabled: false,
    },
    summary_goal: joinText([
      inputConfig.summary_goal,
      "Perform a deep follow-up analysis for the selected candidate items using extracted full-text snippets when available.",
    ]),
    output_instructions: joinText([
      inputConfig.output_instructions,
      sourceLine,
      "This is the second-stage deep analysis pass. Focus on what the full text changes relative to the abstract-level screening: concrete contributions, methods, limitations, evidence, and recommended next actions.",
    ]),
  };
}

function effectiveInputConfig(rule: SourcePostProcessingRuleRow): SourcePostProcessingInputConfig {
  const inputConfig = normalizeInputConfig(rule.input_config_json);
  if (inputConfig.structured_output_schema_id !== "source_post_processing.result.v1") {
    return inputConfig;
  }
  return {
    ...inputConfig,
    item_limit: Math.min(
      inputConfig.item_limit,
      SOURCE_POST_PROCESSING_LIMITS.researchStructuredOutputBatchSize,
    ),
  };
}

/**
 * How much prompt one screening run may spend, in characters.
 *
 * The window is the model's, read from the model registry. A flat character
 * cap silently splits one intake into repeated screening runs and asks the
 * reviewer to approve the same intake more than once.
 */
export function promptBudgetCharsFor(model: string | null): number {
  if (!model) return SOURCE_POST_PROCESSING_PROMPT_BUDGET_FLOOR_CHARS;
  const spec = resolveModelWindow(model);
  const availableTokens = spec.contextWindowTokens
    - spec.defaultOutputReserveTokens
    - spec.providerOverheadTokens;
  return Math.max(
    SOURCE_POST_PROCESSING_PROMPT_BUDGET_FLOOR_CHARS,
    Math.floor(availableTokens / SOURCE_POST_PROCESSING_PROMPT_BYTES_PER_CHAR),
  );
}

function fitBatchToPromptBudget(
  batch: SourcePostProcessingInputBatch,
  inputConfig: SourcePostProcessingInputConfig,
  budgetChars: number,
): SourcePostProcessingInputBatch {
  if (batch.items.length <= 1) return batch;
  const available = Math.max(
    6_000,
    budgetChars -
      SOURCE_POST_PROCESSING_PROMPT_FIXED_RESERVE_CHARS -
      estimateInputConfigPromptChars(inputConfig),
  );
  const evidenceByItem = new Map<string, EvidenceRow[]>();
  for (const row of batch.evidence) {
    if (!row.source_item_id) continue;
    const current = evidenceByItem.get(row.source_item_id) ?? [];
    current.push(row);
    evidenceByItem.set(row.source_item_id, current);
  }
  const kept: SourceItemRow[] = [];
  let used = 0;
  for (const item of batch.items) {
    const cost = estimateItemPromptChars(item, inputConfig) +
      (evidenceByItem.get(item.id) ?? []).reduce((sum, row) => sum + estimateEvidencePromptChars(row), 0);
    if (kept.length > 0 && used + cost > available) break;
    kept.push(item);
    used += cost;
  }
  if (kept.length === batch.items.length) return batch;
  const keptIds = new Set(kept.map((item) => item.id));
  const last = kept[kept.length - 1]!;
  return {
    items: kept,
    evidence: batch.evidence.filter((row) => row.source_item_id ? keptIds.has(row.source_item_id) : true),
    cursorBefore: batch.cursorBefore,
    cursorAfter: {
      id: last.id,
      created_at: timestampString(last.created_at) ?? new Date().toISOString(),
    },
  };
}

function estimateInputConfigPromptChars(inputConfig: SourcePostProcessingInputConfig): number {
  const profile = inputConfig.relevance_profile;
  const profileChars = profile
    ? textChars(
      profile.objective,
      ...profile.include_criteria,
      ...profile.exclude_criteria,
      ...profile.must_have,
      ...profile.nice_to_have,
      profile.decision_policy?.relevant,
      profile.decision_policy?.maybe,
      profile.decision_policy?.not_relevant,
    )
    : 0;
  const retrievalReserve = inputConfig.retrieval_context.enabled
    ? inputConfig.retrieval_context.domains.length * inputConfig.retrieval_context.max_results_per_domain * 1_000
    : 0;
  return textChars(inputConfig.summary_goal, inputConfig.output_instructions, inputConfig.retrieval_context.query) +
    profileChars +
    retrievalReserve;
}

function estimateItemPromptChars(item: SourceItemRow, inputConfig: SourcePostProcessingInputConfig): number {
  const metadata = boundedJsonChars(item.metadata_json, 1_200);
  const extractedTextReserve = inputConfig.content_source === "excerpt_only"
    ? 0
    : SOURCE_POST_PROCESSING_EXTRACTED_TEXT_SNIPPET_RESERVE_CHARS;
  return textChars(
    item.title,
    item.author,
    item.source_uri,
    item.source_domain,
    item.source_external_id,
    item.excerpt,
    metadata,
  ) + extractedTextReserve + 400;
}

function estimateEvidencePromptChars(row: EvidenceRow): number {
  return textChars(row.title, row.content_excerpt, boundedJsonChars(row.metadata_json, 600)) + 240;
}

function textChars(...values: Array<string | null | undefined>): number {
  return values.reduce((sum, value) => sum + (value?.length ?? 0), 0);
}

function boundedJsonChars(value: unknown, maxChars: number): string {
  if (value === null || value === undefined) return "";
  try {
    return excerptHead(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function errorCodeFromRun(run: RunRecord): string | null {
  const errorJson = recordValue(run.error_json);
  return stringValue(errorJson.error_code);
}

function structuredOutput(run: RunRecord, expectedSchemaId: string | null): string {
  // canonicalRunOutput() nests the model/tool result under `.result`
  // (schema_version: "run_output.v1" at the envelope's top level); read
  // through that wrapper instead of treating the envelope itself as the
  // result, or every schema/output_text lookup below sees undefined.
  const output = runOutputResult(run.output_json);
  if (expectedSchemaId) {
    if (output.schema !== expectedSchemaId) {
      throw new HttpError(422, `Structured output schema must be ${expectedSchemaId}`);
    }
    return JSON.stringify(output);
  }
  const value = output.output_text;
  return typeof value === "string" ? value : "";
}

function disabledRetrievalContext(
  domains: SourcePostProcessingRetrievalDomain[],
): SourcePostProcessingRetrievalContextSnapshot {
  return {
    enabled: false,
    query: null,
    domains,
    pinned: [],
    items: [],
  };
}

function retrievalContextDomainConfig(domain: SourcePostProcessingRetrievalDomain): RetrievalContextDomainConfig {
  if (domain === "memory") {
    return {
      registry: memoryRetrievalRegistry,
      objectTypes: ["memory_entry"],
      surface: "source_post_processing_retrieval_context_memory",
    };
  }
  if (domain === "project") {
    return {
      registry: projectRetrievalRegistry,
      objectTypes: ["project_public_summary"],
      surface: "source_post_processing_retrieval_context_project",
    };
  }
  if (domain === "source") {
    return {
      registry: sourceRetrievalRegistry,
      objectTypes: ["source_item", "extracted_evidence"],
      surface: "source_post_processing_retrieval_context_source",
    };
  }
  return {
    registry: knowledgeRetrievalRegistry,
    surface: "source_post_processing_retrieval_context_knowledge",
  };
}

function retrievalContextRef(
  domain: SourcePostProcessingRetrievalDomain,
  item: RetrievalSearchResult,
): SourcePostProcessingRetrievalContextRef {
  return {
    ref: contextRefKey(domain, item.object_type, item.object_id),
    domain,
    object_type: item.object_type,
    object_id: item.object_id,
    title: item.title,
    snippet: item.snippet,
    score: item.score,
    source_refs: item.source_refs,
  };
}

/**
 * What the instruction of a post-processing Run is rendered from, frozen in its immutable contract
 * (`source_post_processing_inputs_json`) by this writer alone: the Source items and evidence of the prompt batch, the
 * extracted text read for each item with the Artifact it came from and that content's digest, the connection, and
 * every object the retrieval context quoted (pinned or found). The model channel derives the Run text's closure from
 * it (`runs/runModelClosure.ts`), so a reader is given that text only with each of these read in full.
 */
export interface SourcePostProcessingRunInputs {
  version: 1;
  post_processing_run_id: string;
  connection_id: string;
  items: string[];
  evidence: string[];
  extracted_text: Array<{ item: string; artifact: string; sha256: string }>;
  retrieval: Array<{ resource_type: string; id: string }>;
}

function postProcessingRunInputs(input: {
  postProcessingRunId: string;
  connectionId: string;
  itemIds: string[];
  evidenceIds: string[];
  extractedText: Array<{ item: string; artifact: string; sha256: string }>;
  retrievalContext: SourcePostProcessingRetrievalContextSnapshot;
}): SourcePostProcessingRunInputs {
  return {
    version: 1,
    post_processing_run_id: input.postProcessingRunId,
    connection_id: input.connectionId,
    items: [...new Set(input.itemIds)],
    evidence: [...new Set(input.evidenceIds)],
    extracted_text: input.extractedText,
    retrieval: [...input.retrievalContext.pinned, ...input.retrievalContext.items]
      // As content types (`retrievalLineageRef`): a Note as a Space object, a Memory entry as Memory.
      .map((ref) => retrievalLineageRef(ref)),
  };
}

function retrievalContextRefs(context: SourcePostProcessingRetrievalContextSnapshot): string[] {
  return [...context.pinned, ...context.items].map((item) => item.ref);
}

function refKey(objectType: RetrievalObjectType, objectId: string): string {
  return `${objectType}:${objectId}`;
}

function contextRefKey(
  domain: SourcePostProcessingRetrievalDomain,
  objectType: RetrievalObjectType,
  objectId: string,
): string {
  return `${domain}:${objectType}:${objectId}`;
}

/**
 * How widely a Proposal that quotes several Source items may be published.
 *
 * The narrowest of what it quotes. One restricted candidate beside shared
 * ones must not publish the lot at `space_shared`.
 */
function narrowestItemVisibility(items: readonly { visibility: string; access_level?: string | null }[]): string {
  const order = ["private", "selected_users", "space_shared"];
  let narrowest = order.length - 1;
  for (const item of items) {
    const index = order.indexOf(item.visibility);
    // An unrecognised value is the narrowest known level. `indexOf` returns
    // -1 for it; treating -1 as narrower than every known level then fails
    // `ck_proposals_visibility`.
    narrowest = Math.min(narrowest, index === -1 ? 0 : index);
    // A `space_shared` item served at `summary` is withheld from most readers;
    // republishing its excerpt Space-wide is that withholding undone.
    if (item.access_level && item.access_level !== "full") narrowest = 0;
  }
  return order[narrowest]!;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTransientPostProcessingError(error: unknown): boolean {
  if (error instanceof HttpError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 429) {
    return false;
  }
  const message = errorMessage(error).toLowerCase();
  return [
    "timeout",
    "timed out",
    "rate limit",
    "too many requests",
    "econnreset",
    "econnrefused",
    "etimedout",
    "temporary",
    "temporarily",
    "503",
    "502",
    "504",
  ].some((pattern) => message.includes(pattern));
}

function inCooldown(lastFiredAt: unknown, cooldownSeconds: number): boolean {
  if (cooldownSeconds <= 0 || !lastFiredAt) return false;
  const ts = Date.parse(String(lastFiredAt));
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < cooldownSeconds * 1000;
}

/** What a rule's actions produce, in the vocabulary of a Source offer's processing-rule outputs. */
export function ruleOutputs(actions: SourcePostProcessingActions): string[] {
  return PROCESSING_RULE_OUTPUTS.filter((output) => actions[output]);
}
