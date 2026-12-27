import {browserScheduleMonitor,browserSlot,probeBrowserSchedule,scheduledBrowser} from './browserSchedule.js';
import {enqueueAutomationFire} from './fireIntent.js';
import {automationFireSnapshot} from './fireSnapshot.js';
import {withAutomationEffectAuthority,admitAutomationEffect} from './effectAuthority.js';
import {withJobEffectAuthority,lockCurrentJobClaim} from '../jobs/effectAuthority.js';
import type {JobEnvelopeForHandler} from '../jobs/handlerRegistry.js';
import type { ServerConfig } from "../../config.js";
import { AutomationAuthorityChangedError, lockAutomationFire } from "./configurationAuthority.js";
import { isProjectSharedAutomation } from "./sharedAuthority.js";
import type { AutomationTargetType } from "@rainver/protocol";
import {
  OperationalAlertService,
  safelyEmitOperationalAlert,
  type OperationalAlertPort,
} from "../notifications/operationalAlerts.js";
import { getDbPool, type PoolClient } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { isSpaceOwnerOrAdmin } from "../access/roles.js";
import { lockActiveProjectForMutation } from "../projects/access.js";
import { enforce } from "../policy/index.js";
import { loadActionRegistry } from "../policy/actionRegistry.js";
import { computeDecision } from "../policy/gateway.js";
import { PgRunRepository } from "../runs/repository.js";
import { isRuntimeInstallationReady } from "../routing/repository.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { getAgentRuntimeDefinition } from "../runtimeAdapters/runtimeDefinitions.js";
import { resolveEvolvableAssetVersion } from "../evolution/assetResolutionService.js";
import { WorkflowExecutionService } from "./workflowExecutionService.js";
import { computeNextRunAt, InvalidScheduleError, normalizeScheduleConfig } from "./schedule.js";
import {
  PgAutomationRepository,
  automationOpsView,
  automationToOut,
  type AutomationRepositoryPort,
  type AutomationRow,
} from "./repository.js";
import {
  requireAutomationTargetHandler,
  type AutomationTargetExecutionContext,
  type AutomationTargetPreflightInput,
} from "./targetRegistry.js";
import { registerAutomationOwnedTargetHandlers } from "./targetHandlers.js";
import { loadAutomationTargetDefinition } from "./targetDefinitions.js";
import {
  automationBudgetSource,
  automationContract,
  fireResponsibility,
  type FireResponsibility,
  lockActiveAutomation,
  lockAndCheckAutomationBudget,
  AutomationNotActiveError,
  automationScheduleWasHandled,
} from "./targetSupport.js";
import { nonBlankString, objectValue } from '../routeUtils/values.js';

const VALID_TRIGGER_TYPES = new Set(["manual", "schedule"]);
const VALID_STATUSES = new Set(["active", "paused", "archived"]);
const AUTOMATION_TARGET_AGENT_RUN = "agent_run";
const AUTOMATION_TARGET_WORKFLOW = "workflow";
const AUTOMATION_TARGET_AUTONOMOUS_TICK = "autonomous_tick";
const AUTOMATION_TARGET_INFORMATION_DIGEST = "information_digest";
const DEFAULT_AUTONOMY_CRON = "0 * * * *";
const AUTONOMY_ENABLE_KEYS = new Set([
  "agent_id",
  "name",
  "observe_only",
  "autonomy_budget",
  "project_ids",
  "runtime_profile_id",
  "cron",
  "timezone",
]);
const CREATE_KEYS = new Set([
  "name",
  "agent_id",
  "project_folder_id",
  "project_id",
  "description",
  "trigger_type",
  "config_json",
  "manager_user_ids",
]);
const UPDATE_KEYS = new Set(["name", "description", "status", "config_json", "project_id", "trigger_type", "manager_user_ids"]);
const FORBIDDEN_CONFIG_KEYS = new Set([
  "api_key",
  "token",
  "secret",
  "password",
  "credential",
  "personal_context_block",
  "approved_by_user",
  "approved_by_granting_user",
  "approval_status",
  "is_approved",
  "auto_approved",
  "pre_approved",
]);
const FORBIDDEN_COMPACT_CONFIG_KEYS = new Set([
  "apikey",
  "token",
  "authtoken",
  "accesstoken",
  "refreshtoken",
  "bearertoken",
  "clientsecret",
  "personalcontextblock",
  "approvedbyuser",
  "approvedbygrantinguser",
  "approvalstatus",
  "isapproved",
  "autoapproved",
  "preapproved",
]);
const MAX_CONFIG_JSON_BYTES = 8192;
const MAX_CONFIG_DEPTH = 8;
const MAX_CONFIG_STRING_LENGTH = 2048;
const VALID_RISK_LEVELS = new Set(["low", "medium", "high", "critical"]);

interface AgentPreflightRow {
  status: string;
  current_version_id: string | null;
  version_id: string | null;
  runtime_profile_id: string | null;
  profile_runtime_key: string | null;
  profile_model_provider_id: string | null;
  profile_runtime_installation: string | null;
  profile_execution_host_kind: string | null;
  profile_host_capabilities_json: unknown;
  version_risk_level: "low" | "medium" | "high" | "critical" | null;
  max_run_time_seconds: number | null;
}

export class AutomationService {
  private readonly alerts: OperationalAlertPort | null;

  constructor(
    private readonly config: ServerConfig,
    private readonly repo: AutomationRepositoryPort,
    alerts?: OperationalAlertPort | null,
    private readonly configurationTransaction?: Queryable,
  ) {
    registerAutomationOwnedTargetHandlers();
    this.alerts = alerts === undefined ? OperationalAlertService.fromConfig(config) : alerts;
  }

  /** Configuration only: the caller owns the transaction and its lifetime.
   * Repository writes, policy audits and preflight reads use that same port.
   * Fire targets retain their separate durable execution owners.
   */
  static forConfigurationTransaction(
    config: ServerConfig,
    db: Queryable,
  ): Pick<AutomationService, "create" | "update" | "enableAutonomy"> {
    return new AutomationService(config, new PgAutomationRepository(db), null, db);
  }

  /** Admission only. The caller owns locks and commit; no target work runs here. */
  static forFireAdmissionTransaction(config: ServerConfig, db: Queryable): Pick<AutomationService, "prepareFire"> {
    return new AutomationService(config, new PgAutomationRepository(db), null, db);
  }

  async create(input: {
    spaceId: string;
    ownerUserId: string;
    body: Record<string, unknown>;
  }): Promise<AutomationRow> {
    rejectExtraKeys(input.body, CREATE_KEYS);
    const name = requiredString(input.body.name, "name", 256);
    const agentId = requiredString(input.body.agent_id, "agent_id");
    await this.assertAgentReadable(input.spaceId, input.ownerUserId, agentId);
    const projectFolderId = optionalString(input.body.project_folder_id, "project_folder_id");
    const projectId = optionalString(input.body.project_id, "project_id");
    const triggerType = optionalString(input.body.trigger_type, "trigger_type") ?? "manual";
    if (!VALID_TRIGGER_TYPES.has(triggerType)) {
      throw new HttpError(422, `Unsupported trigger_type ${JSON.stringify(triggerType)}`);
    }
    let configJson = validateConfigJson(input.body.config_json);
    if (triggerType === "schedule") {
      try {
        configJson = normalizeScheduleConfig(configJson);
      } catch (error) {
        if (error instanceof InvalidScheduleError) throw new HttpError(422, error.message);
        throw error;
      }
    }
    const targetType = await automationTargetType(configJson);
    await assertUserSelectableTarget(targetType);
    configJson = await normalizeWorkflowConfig(configJson, {
      targetType,
      triggerType,
      spaceId: input.spaceId,
      userId: input.ownerUserId,
      agentId,
      projectId,
      databaseUrl: this.config.databaseUrl,
      db: this.configurationTransaction,
    });
    if (projectId) {
      if (targetType !== AUTOMATION_TARGET_AGENT_RUN && targetType !== AUTOMATION_TARGET_WORKFLOW) {
        throw new HttpError(422, "project_id is only supported for agent_run and workflow automations");
      }
      await this.repo.assertProjectWriter(input.spaceId, projectId, input.ownerUserId);
    }
    const managerUserIds = input.body.manager_user_ids === undefined || input.body.manager_user_ids === null
      ? null
      : await this.repo.normalizeManagers({
          spaceId: input.spaceId, projectId: projectId ?? null, actorUserId: input.ownerUserId, managerUserIds: input.body.manager_user_ids,
        });
    await this.enforceAction("automation.create", input.spaceId, input.ownerUserId, {
      agent_id: agentId,
      trigger_type: triggerType,
      target_type: targetType,
      project_id: projectId ?? null,
      project_writer: Boolean(projectId),
    });
    const preflightSnapshot = await this.runTargetPreflight({
      targetType,
      spaceId: input.spaceId,
      actorUserId: input.ownerUserId,
      agentId,
      projectFolderId,
      projectId,
      automationPreAuthorized: isUnattendedTrigger(triggerType),
      configJson,
      // No fire to decide: what a configuration-time preflight answers is
      // whether this automation can run on its own.
      triggerOrigin: "automation",
    });
    return this.repo.create({
      spaceId: input.spaceId,
      ownerUserId: input.ownerUserId,
      managerUserIds,
      name,
      description: optionalNullableString(input.body.description, "description"),
      agentId,
      projectFolderId,
      projectId,
      triggerType,
      configJson,
      preflightSnapshot,
    });
  }

  async update(input: {
    spaceId: string;
    automationId: string;
    actorUserId: string;
    body: Record<string, unknown>;
  }): Promise<AutomationRow> {
    rejectExtraKeys(input.body, UPDATE_KEYS);
    const existing = await this.repo.get(input.spaceId, input.automationId, {
      readableBy: input.actorUserId,
      includeOpsView: true,
    });
    if (!existing) throw new HttpError(404, `Automation '${input.automationId}' not found`);
    const status = optionalString(input.body.status, "status");
    if (status && !VALID_STATUSES.has(status)) {
      throw new HttpError(422, `Invalid status ${JSON.stringify(status)}`);
    }
    // A personal Automation's prompt, target, configuration, Project and
    // enablement are its responsible person's to change. A Project-bound one
    // is the Project's shared work: every person who may manage it
    // (`canManageAutomation`: a current Project writer, within any explicit
    // restriction) changes it as themselves. Anyone else — a Space owner/admin
    // who does not manage it included — may only stop it, by pausing or
    // archiving; re-enabling is a manager's decision.
    const manages = existing.access !== "ops" && await this.repo.canManage(existing, input.actorUserId);
    if (!manages) {
      return this.stopAsAdministrator(input, existing, status);
    }
    let configJson =
      Object.prototype.hasOwnProperty.call(input.body, "config_json") && input.body.config_json !== null
        ? validateConfigJson(input.body.config_json)
        : undefined;
    // The owner may turn a manual Automation into a scheduled one (or back) in place: its prompt, target, Project,
    // grants and history stay; only when it fires changes.
    const requestedTrigger = optionalString(input.body.trigger_type, "trigger_type");
    if (requestedTrigger && !VALID_TRIGGER_TYPES.has(requestedTrigger)) {
      throw new HttpError(422, `Unsupported trigger_type ${JSON.stringify(requestedTrigger)}`);
    }
    const nextTrigger = requestedTrigger ?? existing.trigger_type;
    const triggerChanged = nextTrigger !== existing.trigger_type;
    if (triggerChanged && !configJson) configJson = existing.config_json ?? {};
    if (configJson && nextTrigger === "schedule") {
      try {
        configJson = normalizeScheduleConfig(configJson, { previous: triggerChanged ? null : existing.config_json });
      } catch (error) {
        if (error instanceof InvalidScheduleError) throw new HttpError(422, error.message);
        throw error;
      }
    }
    const nextTargetType = await automationTargetType(configJson ?? existing.config_json);
    const existingTargetType = await automationTargetType(existing.config_json);
    if (configJson && nextTargetType !== existingTargetType) {
      await assertUserSelectableTarget(nextTargetType);
    }
    const hasProjectKey = Object.prototype.hasOwnProperty.call(input.body, "project_id");
    const nextProjectId = hasProjectKey
      ? optionalString(input.body.project_id, "project_id")
      : existing.project_id;
    const hasManagersKey = Object.prototype.hasOwnProperty.call(input.body, "manager_user_ids");
    const managerUserIds = hasManagersKey
      ? await this.repo.normalizeManagers({
          spaceId: input.spaceId, projectId: nextProjectId ?? null, actorUserId: input.actorUserId,
          managerUserIds: input.body.manager_user_ids ?? null,
          // A move to another Project starts without a restriction; within the Project the one in force bounds it.
          existing: nextProjectId === existing.project_id ? existing.manager_user_ids ?? null : null,
        })
      : undefined;
    const leavesProject = hasProjectKey && Boolean(existing.project_id) && nextProjectId !== existing.project_id;
    if (leavesProject) await this.repo.assertMayLeaveProject(existing, input.actorUserId);
    if (
      nextProjectId
      && nextTargetType !== AUTOMATION_TARGET_AGENT_RUN
      && nextTargetType !== AUTOMATION_TARGET_WORKFLOW
      && nextTargetType !== AUTOMATION_TARGET_INFORMATION_DIGEST
    ) {
      throw new HttpError(422, "project_id is only supported for agent_run, workflow, and Project information_digest automations");
    }
    const authorityProjectId = nextProjectId ?? existing.project_id;
    configJson = configJson
      ? await normalizeWorkflowConfig(configJson, {
          targetType: nextTargetType,
          triggerType: nextTrigger,
          spaceId: input.spaceId,
          userId: input.actorUserId,
          agentId: existing.agent_id,
          projectId: nextProjectId,
          databaseUrl: this.config.databaseUrl,
          db: this.configurationTransaction,
        })
      : configJson;
    let hasProjectWriterAuthority = false;
    if (authorityProjectId) {
      await this.repo.assertProjectWriter(input.spaceId, authorityProjectId, input.actorUserId);
      hasProjectWriterAuthority = true;
    }
    // Moving an Automation takes authority over where it comes from, not only
    // where it goes: the owner still needs write access to the Project it
    // leaves.
    if (hasProjectKey && nextProjectId !== existing.project_id && existing.project_id) {
      await this.repo.assertProjectWriter(input.spaceId, existing.project_id, input.actorUserId);
    }
    await this.enforceAction("automation.update", input.spaceId, input.actorUserId, {
      agent_id: existing.agent_id,
      target_type: nextTargetType,
      project_id: authorityProjectId ?? null,
      project_writer: hasProjectWriterAuthority,
      actor_is_owner: input.actorUserId === existing.owner_user_id,
    }, input.automationId);
    // Preflight gates an Automation that will run, as it will run. Pausing,
    // archiving or renaming one changes neither, and must stay possible when
    // the target has stopped being runnable — that is when it is needed.
    const nextStatus = status ?? existing.status;
    const runnableChange = configJson !== undefined
      || (hasProjectKey && nextProjectId !== existing.project_id)
      || nextStatus !== existing.status
      || triggerChanged;
    // Whoever changes what or when it runs, or turns it back on, sets the
    // unattended work up from then on and becomes its responsible person
    // (ADR 0003 §5): later runs use their authority and grant, never the
    // previous person's. Pausing, archiving, renaming or a restriction change
    // hands nothing over. The Agent must be theirs to use.
    const takesOver = input.actorUserId !== existing.owner_user_id
      && ((nextStatus === "active"
        && (configJson !== undefined || (hasProjectKey && nextProjectId !== existing.project_id) || triggerChanged
          || (status === "active" && existing.status !== "active")))
        // Moved out of its Project it is the mover's from then on, never left with someone who may not read it.
        || (leavesProject && isProjectSharedAutomation(existing)));
    if (takesOver) await this.assertAgentReadable(input.spaceId, input.actorUserId, existing.agent_id);
    if (nextTargetType !== AUTOMATION_TARGET_AGENT_RUN && nextStatus === "active" && runnableChange) {
      await this.runTargetPreflight({
        targetType: nextTargetType,
        spaceId: input.spaceId,
        actorUserId: input.actorUserId,
        agentId: existing.agent_id,
        projectFolderId: existing.project_folder_id,
        projectId:
          nextTargetType === AUTOMATION_TARGET_WORKFLOW
          || nextTargetType === AUTOMATION_TARGET_INFORMATION_DIGEST
            ? nextProjectId
            : null,
        automationPreAuthorized: isUnattendedTrigger(nextTrigger),
        configJson: configJson ?? existing.config_json,
        triggerOrigin: "automation",
      });
    }
    return this.repo.update(input.spaceId, input.automationId, {
      name: optionalString(input.body.name, "name", 256) ?? undefined,
      description:
        input.body.description === undefined
          ? undefined
          : optionalNullableString(input.body.description, "description"),
      status: status ?? undefined,
      config_json: configJson,
      project_id: hasProjectKey ? nextProjectId : undefined,
      trigger_type: triggerChanged ? nextTrigger : undefined,
      manager_user_ids: managerUserIds,
      owner_user_id: takesOver ? input.actorUserId : undefined,
      actor_user_id: input.actorUserId,
    });
  }

  /**
   * A Space owner's or admin's stop-loss on someone else's Automation: pause
   * or archive, nothing else. It never reads or rewrites the content and
   * never preflights, so an Automation that stopped being runnable can always
   * be stopped. Anyone else who is not the owner is refused.
   */
  private async stopAsAdministrator(
    input: { spaceId: string; automationId: string; actorUserId: string; body: Record<string, unknown> },
    existing: AutomationRow,
    status: string | null,
  ): Promise<AutomationRow> {
    const role = await this.repo.getMembershipRole(input.spaceId, input.actorUserId);
    const onlyStatus = Object.keys(input.body).every((key) => key === "status");
    if (!isSpaceOwnerOrAdmin(role) || !onlyStatus || (status !== "paused" && status !== "archived")) {
      throw new HttpError(403, "Only its owner can change this Automation; a Space owner or admin may pause or archive it");
    }
    await this.enforceAction("automation.update", input.spaceId, input.actorUserId, {
      agent_id: existing.agent_id,
      target_type: await automationTargetType(existing.config_json),
      project_id: existing.project_id ?? null,
      project_writer: false,
      actor_is_owner: false,
    }, input.automationId);
    const stopped = await this.repo.update(input.spaceId, input.automationId, { status, actor_user_id: input.actorUserId });
    return existing.access === "ops" ? automationOpsView(stopped) : stopped;
  }

  /**
   * Self-service enable/reconfigure of the caller's own Always-on
   * (`autonomous_tick`) Automation. `autonomous_tick` is deliberately
   * `user_selectable: false` in the target registry — it cannot be created
   * through the generic `create()` body, which accepts an open-ended
   * `config_json` for a control-plane target with a fixed shape and identity
   * model. This is the one narrow, purpose-built path around that gate: any
   * active Space member may enable their own tick, scoped to their own
   * identity and an Agent they can read — the floor every automation has
   * (`assertAgentReadable`), with no ownership check beyond it. It is not an
   * admin/owner-only action, unlike other Automation targets.
   */
  async enableAutonomy(input: {
    spaceId: string;
    actorUserId: string;
    body: Record<string, unknown>;
  }): Promise<AutomationRow> {
    rejectExtraKeys(input.body, AUTONOMY_ENABLE_KEYS);
    const agentId = requiredString(input.body.agent_id, "agent_id");
    await this.assertAgentReadable(input.spaceId, input.actorUserId, agentId);
    const name = optionalString(input.body.name, "name", 256) ?? "Always-on";
    const configJson = buildAutonomyConfigJson(input.body);
    try {
      computeNextRunAt(configJson);
    } catch (error) {
      if (error instanceof InvalidScheduleError) throw new HttpError(422, error.message);
      throw error;
    }
    await this.enforceAction("automation.create", input.spaceId, input.actorUserId, {
      agent_id: agentId,
      trigger_type: "schedule",
      target_type: AUTOMATION_TARGET_AUTONOMOUS_TICK,
      project_id: null,
      project_writer: false,
      actor_is_owner: true,
    });
    const preflightSnapshot = await this.runTargetPreflight({
      targetType: AUTOMATION_TARGET_AUTONOMOUS_TICK,
      spaceId: input.spaceId,
      actorUserId: input.actorUserId,
      agentId,
      projectFolderId: null,
      projectId: null,
      automationPreAuthorized: true,
      configJson,
      triggerOrigin: "automation",
    });
    return this.repo.upsertAutonomyAutomation({
      spaceId: input.spaceId,
      ownerUserId: input.actorUserId,
      agentId,
      name,
      configJson,
      preflightSnapshot,
    });
  }

  /**
   * An automation runs its Agent on its creator's behalf; naming one they
   * cannot read would reach its prompt and config through the Runs it starts.
   */
  private async assertAgentReadable(spaceId: string, userId: string, agentId: string): Promise<void> {
    if (!(await this.repo.canReadAgent(spaceId, userId, agentId))) throw new HttpError(404, "Agent not found");
  }

  /** The caller's own Always-on Automation, or null if never enabled. */
  async getOwnAutonomyAutomation(input: {
    spaceId: string;
    actorUserId: string;
  }): Promise<AutomationRow | null> {
    const rows = await this.repo.list(input.spaceId);
    return (
      rows.find(
        (row) =>
          row.owner_user_id === input.actorUserId
          && row.config_json?.target_type === AUTOMATION_TARGET_AUTONOMOUS_TICK,
      ) ?? null
    );
  }

  async prepareFire(input: {
    spaceId: string;
    automationId: string;
    actorUserId: string;
    prompt?: string | null;
    instruction?: string | null;
    triggerType?: string;
    triggerContext?: Record<string, unknown> | null;
  }): Promise<AutomationTargetExecutionContext> {
    if (this.configurationTransaction) {
      await lockAutomationFire(this.configurationTransaction, input.spaceId, input.actorUserId, {
        space_id: input.spaceId, automation_id: input.automationId,
        prompt: input.prompt, instruction: input.instruction, trigger_type: input.triggerType ?? "manual",
      });
    }
    // Firing runs the Automation's content, so it takes reading it: a
    // personal Automation is fired by its owner, a Project one by a Project
    // reader who also writes there (below). A Space owner/admin's operations
    // view is a way to stop one, not to run it.
    const auto = await this.repo.get(input.spaceId, input.automationId, { readableBy: input.actorUserId });
    if (!auto) throw new HttpError(404, `Automation '${input.automationId}' not found`);
    if (auto.status !== "active") {
      throw new AutomationNotActiveError(auto.status);
    }
    // The work decision's execute gate, as the work itself (ADR 0040), in the admission transaction that `fire` reruns
    // before every effect (`check`): a Project deleted meanwhile stops what is still to come.
    const gateDb = this.configurationTransaction;
    if (gateDb) try {
      const { assertWorkExecutes } = await import("../access/workSubjects.js");
      await assertWorkExecutes(gateDb, "automation", input.spaceId, auto.id);
    } catch (error) {
      const { WorkAuthorityRefusal } = await import("../access/workAuthority.js");
      if (error instanceof WorkAuthorityRefusal) throw new HttpError(409, `This Automation cannot run now (${error.decision.reason}).`, { code: `work_${error.decision.reason}` });
      throw error;
    }
    const triggerType = input.triggerType ?? "manual";
    if (!VALID_TRIGGER_TYPES.has(triggerType)) {
      throw new HttpError(422, `Unsupported trigger_type ${JSON.stringify(triggerType)}`);
    }
    const targetType = await automationTargetType(auto.config_json);
    let hasProjectWriterAuthority = false;
    if (auto.project_id) {
      await this.repo.assertProjectWriter(input.spaceId, auto.project_id, input.actorUserId);
      // Running it is managing it: the same rule, read live, for a press and
      // for the schedule's responsible person alike.
      if (!(await this.repo.canManage(auto, input.actorUserId))) {
        throw new HttpError(403, "Only the people who manage this Project Automation can run it");
      }
      hasProjectWriterAuthority = true;
    }
    const preAuthorized = await this.repo.hasActiveGrant(input.spaceId, auto.id);
    // Decided once, before anything judges this fire: the authorization record,
    // the preflight's policy checks and every Run this execution creates have
    // to be about the same Run (ADR 0003 §5).
    const responsibility = fireResponsibility(auto, input, triggerType);
    await this.enforceAction("automation.fire", input.spaceId, input.actorUserId, {
      agent_id: auto.agent_id,
      trigger_type: triggerType,
      trigger_origin: responsibility.triggerOrigin,
      automation_pre_authorized: preAuthorized,
      target_type: targetType,
      project_id: auto.project_id ?? null,
      project_writer: hasProjectWriterAuthority,
      actor_is_owner: input.actorUserId === auto.owner_user_id,
    }, auto.id);
    const preflightSnapshot = await this.runTargetPreflight({
      targetType,
      spaceId: input.spaceId,
      actorUserId: input.actorUserId,
      agentId: auto.agent_id,
      projectFolderId: auto.project_folder_id,
      projectId: auto.project_id,
      automationPreAuthorized: preAuthorized,
      configJson: auto.config_json,
      triggerOrigin: responsibility.triggerOrigin,
    });

    return {
      config: this.config,
      repo: this.repo,
      host: this,
      automation: auto,
      fireInput: input,
      triggerType,
      responsibility,
      preflightSnapshot,
      advanceSchedule: false,
    };
  }

  async fire(input: Parameters<AutomationService['prepareFire']>[0], options: {snapshot?:string;job?:JobEnvelopeForHandler;advanceSchedule?:boolean;scheduleSlot?:string|null} = {}): Promise<Record<string, unknown>> {
    // Tests without a configured DB retain their repository port. Production
    // admission always has its own short transaction; no transaction spans IO.
    if (!this.config.databaseUrl) {
      const context=await this.prepareFire(input);
      const result=await requireAutomationTargetHandler(await automationTargetType(context.automation.config_json)).execute(context);
      if(context.triggerType==='manual')await this.repo.recordFire(input.spaceId,context.automation.id);
      return result;
    }
    const pool=getDbPool(this.config.databaseUrl);
    const prepare=async(db:Queryable)=>{
      const context=await AutomationService.forFireAdmissionTransaction(this.config,db).prepareFire(input);
      const snapshot=await automationFireSnapshot(db,context);
      return {context,snapshot};
    };
    const first=await withTransaction(pool,prepare);
    const expected=options.snapshot??first.snapshot;
    if(first.snapshot!==expected)throw new HttpError(409,'Automation fire configuration changed');
    const check=async(tx:Queryable)=>{
      const live=await prepare(tx);
      if(live.snapshot!==expected)throw new HttpError(409,'Automation fire configuration changed');
      if(options.job)await lockCurrentJobClaim(tx,options.job);
    };
    const work=()=>withAutomationEffectAuthority(check,async()=>{
      const context={...first.context,automation:options.scheduleSlot?{...first.context.automation,next_run_at:options.scheduleSlot}:first.context.automation,advanceSchedule:options.advanceSchedule??false};
      const result=await requireAutomationTargetHandler(await automationTargetType(context.automation.config_json)).execute(context);
      if(context.triggerType==='manual')await withTransaction(pool,async tx=>{
        await check(tx);await new PgAutomationRepository(tx).recordFire(input.spaceId,context.automation.id);
      });
      return result;
    });
    return options.job?withJobEffectAuthority(pool,options.job,work,async tx=>{
      if(tx)await check(tx);else await withTransaction(pool,check);
    }):work();
  }

  async scanAndFire(): Promise<number> {
    if (!this.config.databaseUrl) return 0;
    const now = new Date();
    const due = await this.repo.listDue(now.toISOString());
    const pool = getDbPool(this.config.databaseUrl);
    const monitor = browserScheduleMonitor();
    // The sweep shares the request pool. Keep short DB operations bounded
    // and give all unrelated schedules admission before awaiting browser IO.
    const waiting: { auto: AutomationRow; grant: Awaited<ReturnType<typeof scheduledBrowser>> }[] = [];
    const runWorkers = async <T,>(items: T[], work: (item: T) => Promise<number>) => {
      const pending = items.values();
      const worker = async () => {
        let count = 0;
        for (const item of pending) count += await work(item);
        return count;
      };
      const counts = await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
      return counts.reduce((sum, count) => sum + count, 0);
    };
    const attempt = async (auto: AutomationRow, work: () => Promise<number>) => {
      try {
        return await work();
      } catch (error) {
        if (error instanceof AutomationNotActiveError || error instanceof AutomationAuthorityChangedError) return 0;
        // Admission refusals consume the due slot. Infrastructure failures
        // leave it eligible for the next bounded sweep.
        // Admission refusals consume the due slot: a permanent one (403/404/422, or the work decision's `work_*` refusal —
        // its basis lost, its Project archived) would otherwise be refused again on every sweep. A concurrent change (a
        // 409 without a `work_*` code: configuration changed, a lock lost) and infrastructure failures leave it eligible.
        if (error instanceof HttpError && (([403, 404, 422].includes(error.statusCode)) || isWorkRefusal(error)) &&
            !automationScheduleWasHandled(error)) {
          const advanced = await this.repo.advanceSchedule(auto).catch(() => undefined);
          if (advanced === false) return 0; // Another sweep or edit now owns the slot.
        } else if (error instanceof HttpError && error.statusCode === 409) {
          return 0; // Transient: the next sweep decides it again against the change that won.
        }
        // A personal Automation's owner hears of it themselves; a Project's goes only through the work routing below
        // (its managers, by the decision), never to its responsible person privately. No name or raw error is carried.
        if (!isProjectSharedAutomation(auto)) await safelyEmitOperationalAlert(this.alerts, {
          kind: "automation_fire_failed",
          title: "Automation failed to run",
          message: "A scheduled Automation could not start. Open the automation center for its state.",
          dedupeKey: `automation_fire_failed:${auto.id}`,
          resurface: "changed",
          spaceId: auto.space_id,
          userId: auto.owner_user_id,
          projectId: null,
          payload: {
            automation_id: auto.id,
            trigger_type: auto.trigger_type,
            code: automationFailureCode(error),
          },
        });
        // The same fault to whoever can fix its cause (ADR 0040 stage 2): its managers, the credential holder or the
        // environment's managers; a failure open for a day also reaches the Project's lead.
        await routeAutomationFailure(pool, auto, error).catch(() => undefined);
        return 0;
      }
    };
    const admit = (auto: AutomationRow, grant: Awaited<ReturnType<typeof scheduledBrowser>>, ready: boolean) =>
      withTransaction(pool, async tx => {
        const context = await AutomationService.forFireAdmissionTransaction(this.config, tx).prepareFire({
          spaceId: auto.space_id, automationId: auto.id, actorUserId: auto.owner_user_id, triggerType: "schedule",
        });
        // Another sweep or a reschedule already consumed this exact slot.
        if (context.automation.next_run_at !== auto.next_run_at ||
            JSON.stringify(context.automation.config_json) !== JSON.stringify(auto.config_json)) return 0;
        const currentGrant = await scheduledBrowser(tx, context.automation, true);
        if (JSON.stringify(currentGrant) !== JSON.stringify(grant)) return 0;
        const window = browserSlot(context.automation, currentGrant, ready, now);
        const repo = new PgAutomationRepository(tx);
        if (window.state === "waiting" || window.state === "expired") {
          await new OperationalAlertService(tx).emit({
            kind: "browser_schedule", spaceId: auto.space_id, userId: auto.owner_user_id,
            title: window.state === "expired" ? "Browser check expired" : "Browser check waiting",
            message: window.state === "expired" ? "The approved catch-up window elapsed. No action was retried." :
              "Check the personal Host and local browser connection in Connectors.",
            dedupeKey: "browser_schedule:" + auto.id, resurface: "changed", payload: { slot: window.slot },
          });
          if (window.state === "expired") await repo.advanceSchedule(context.automation);
          return 0;
        }
        const fire = window.state === "ready"
          ? { ...context, automation: { ...context.automation, next_run_at: window.slot } }
          : context;
        await enqueueAutomationFire(tx, fire);
        await repo.advanceSchedule(context.automation);
        return 1;
      });
    const regular = await runWorkers(due, auto => attempt(auto, async () => {
      const grant = await scheduledBrowser(pool, auto);
      if (browserSlot(auto, grant, false, now).state !== "waiting") return admit(auto, grant, false);
      waiting.push({ auto, grant });
      return 0;
    }));
    const browser = await runWorkers(waiting, ({ auto, grant }) => attempt(auto, async () =>
      admit(auto, grant, await probeBrowserSchedule(grant, monitor)),
    ));
    return regular + browser;
  }

  async executeAgentRun(
    context: AutomationTargetExecutionContext,
  ): Promise<Record<string, unknown>> {
    if (!this.config.databaseUrl) {
      throw new HttpError(502, "SERVER_DATABASE_URL is required");
    }
    const result = await withTransaction(getDbPool(this.config.databaseUrl), async (client) => {
      const persisted = await this.persistFire(
        client,
        context.automation,
        context.fireInput,
        context.triggerType,
        context.responsibility,
        context.preflightSnapshot,
      );
      if (context.advanceSchedule) {
        await new PgAutomationRepository(client).advanceSchedule(context.automation);
      }
      return persisted;
    });
    return {
      run_id: result.runId,
      automation_run_id: result.automationRunId,
      trigger_origin: context.responsibility.triggerOrigin,
      preflight_executable: Boolean(context.preflightSnapshot.executable),
    };
  }

  async executeWorkflow(
    context: AutomationTargetExecutionContext,
  ): Promise<Record<string, unknown>> {
    return this.executeWorkflowFire(
      context.automation,
      context.fireInput,
      context.triggerType,
      context.responsibility,
      context.preflightSnapshot,
      { advanceSchedule: context.advanceSchedule },
    );
  }

  private async persistFire(
    client: PoolClient,
    auto: AutomationRow,
    input: {
      spaceId: string;
      actorUserId: string;
      prompt?: string | null;
      instruction?: string | null;
      triggerContext?: Record<string, unknown> | null;
    },
    triggerType: string,
    { triggerOrigin, instructedByUserId }: FireResponsibility,
    preflightSnapshot: Record<string, unknown>,
  ): Promise<{ runId: string; automationRunId: string }> {
    const runs = new PgRunRepository(client);
    const queue = new PgJobQueueRepository(client);
    const automations = new PgAutomationRepository(client);
    await lockAndCheckAutomationBudget(client, auto);

    const instruction = input.instruction ?? null;
    const prompt = input.prompt ?? automationConfiguredPrompt(auto.config_json);
    const triggerContext = input.triggerContext ?? null;

    const grant=triggerOrigin==='automation' && instructedByUserId===auto.owner_user_id
      ? await scheduledBrowser(client,auto):undefined;
    const tools:('browser.page.use'|'browser.page.interact')[]=['browser.page.use'];
    if(grant?.settings.summary && grant.settings.shared_controls?.length) tools.push('browser.page.interact');
    const run = await runs.createQueuedRun({
      ...(grant&&!grant.paused ? {capabilities_json:tools,scenario_tool_allowance:tools} : {}),
      execution_kind: "agent",
      space_id: input.spaceId,
      user_id: instructedByUserId,
      agent_id: auto.agent_id,
      project_folder_id: auto.project_folder_id,
      project_id: auto.project_id,
      prompt,
      instruction,
      trigger_origin: triggerOrigin,
      run_type: "agent",
      mode: "live",
      contract_snapshot: {
        ...automationContract(auto),
        policy_context_json: {
          automation_id: auto.id,
        },
      },
    });
    await queue.enqueue({
      job_type: "agent_run",
      payload: { run_id: run.id },
      space_id: input.spaceId,
      user_id: instructedByUserId,
      agent_id: auto.agent_id,
      project_folder_id: auto.project_folder_id,
    });
    const automationRunId = await automations.createAutomationRun({
      automationId: auto.id,
      targetType: "agent_run",
      runId: run.id,
      // Who pressed the button, which is an audit fact and stays one even when
      // the Run itself is the automation owner's work.
      triggeredByUserId: input.actorUserId,
      triggerType,
      preflightSnapshot,
      triggerContext,
    });
    return { runId: run.id, automationRunId };
  }

  private async executeWorkflowFire(
    auto: AutomationRow,
    input: {
      spaceId: string;
      actorUserId: string;
      prompt?: string | null;
      instruction?: string | null;
      triggerContext?: Record<string, unknown> | null;
    },
    triggerType: string,
    responsibility: FireResponsibility,
    preflightSnapshot: Record<string, unknown>,
    options: { advanceSchedule?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    if (!this.config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    const target = workflowTargetFromConfig(auto.config_json);
    const resolved = await resolveWorkflowTarget(getDbPool(this.config.databaseUrl), {
      spaceId: input.spaceId,
      userId: input.actorUserId,
      projectId: auto.project_id,
      agentId: auto.agent_id,
      target,
    });
    const executionResult = await withTransaction(getDbPool(this.config.databaseUrl), async (client) => {
      await admitAutomationEffect(client);
      // Project before Automation, the order a PATCH takes them in.
      if (auto.project_id) await lockActiveProjectForMutation(client, auto.space_id, auto.project_id);
      await lockActiveAutomation(client, auto);
      const execution = await new WorkflowExecutionService(this.config).start({
        db: client,
        // Whose work the execution is, not who pressed the button: every Run
        // it creates — the coordinator root and each node child — names this
        // person as the one responsible (ADR 0003 §5). `resolveWorkflowTarget`
        // above stays the firer's, because reaching the version is their
        // authority to prove.
        identity: { spaceId: input.spaceId, userId: responsibility.instructedByUserId },
        automation: auto,
        target: resolved,
        triggerType,
        triggerOrigin: responsibility.triggerOrigin,
        prompt: input.prompt ?? automationConfiguredPrompt(auto.config_json) ?? auto.name,
        instruction: input.instruction ?? `Execute automation workflow '${auto.name}'.`,
        inputJson: target.inputJson,
        preflightSnapshot,
        triggerContext: input.triggerContext,
        budgetSources: [automationBudgetSource(auto)],
      });
      const automationRunId = await new PgAutomationRepository(client).createAutomationRun({
        automationId: auto.id,
        targetType: AUTOMATION_TARGET_WORKFLOW,
        runId: execution.rootRunId,
        workflowExecutionId: execution.workflowExecutionId,
        triggeredByUserId: input.actorUserId,
        triggerType,
        preflightSnapshot,
        triggerContext: {
          ...(input.triggerContext ?? {}),
          target_type: AUTOMATION_TARGET_WORKFLOW,
          workflow_asset_key: target.workflowAssetKey,
          workflow_resolution: target.resolution,
          resolved_workflow_version_id: resolved.versionId,
          resolution_trace: resolved.resolutionTrace,
        },
      });
      if (options.advanceSchedule) await new PgAutomationRepository(client).advanceSchedule(auto);
      return { execution, automationRunId };
    });
    return {
      workflow_execution_id: executionResult.execution.workflowExecutionId,
      root_run_id: executionResult.execution.rootRunId,
      scheduled_node_ids: executionResult.execution.scheduledNodeIds,
      automation_run_id: executionResult.automationRunId,
      trigger_origin: responsibility.triggerOrigin,
      target_type: AUTOMATION_TARGET_WORKFLOW,
      workflow_version_id: resolved.versionId,
      preflight_executable: Boolean(preflightSnapshot.executable),
    };
  }

  private async enforceAction(
    action: string,
    spaceId: string,
    actorUserId: string,
    context: Record<string, unknown>,
    resourceId?: string,
  ): Promise<void> {
    const membershipRole = await this.repo.getMembershipRole(spaceId, actorUserId);
    const registry = await loadActionRegistry();
    const result = await enforce({ ...this.config, auditTransaction: this.configurationTransaction }, registry, {
      action,
      actor_type: "user",
      actor_id: actorUserId,
      space_id: spaceId,
      resource_type: "automation",
      resource_id: resourceId ?? null,
      context: { ...context, membership_role: membershipRole ?? "guest" },
      force_record: false,
    });
    if (result.status === "blocked") {
      throw new HttpError(403, result.message ?? "Policy denied");
    }
    if (result.status === "error") {
      throw new HttpError(500, result.message ?? "Policy audit failed");
    }
  }

  /**
   * The policy half of a fire's preflight, decided under the origin the Run
   * will carry. Asserting `automation` here while `fireResponsibility` stamps
   * `manual` on the Run would make two authorities answer differently about
   * one fire — and the stricter one would refuse a Run the person could have
   * started against the Agent directly.
   */
  private async runPreflight(
    spaceId: string,
    actorUserId: string,
    agentId: string,
    projectFolderId: string | null | undefined,
    projectId: string | null | undefined,
    automationPreAuthorized: boolean,
    triggerOrigin: "manual" | "automation",
  ): Promise<Record<string, unknown>> {
    if (!this.config.databaseUrl) return { executable: true, skipped: "database_not_configured" };
    const db = this.configurationTransaction ?? getDbPool(this.config.databaseUrl);
    const agent = await db.query<AgentPreflightRow>(
      `SELECT a.status,
              a.current_version_id,
              av.id AS version_id,
              av.risk_level AS version_risk_level,
              av.max_run_time_seconds,
              arp.id AS runtime_profile_id,
              arp.runtime_key AS profile_runtime_key,
              arp.model_provider_id AS profile_model_provider_id,
              arp.runtime_installation AS profile_runtime_installation,
              arp.execution_host_kind AS profile_execution_host_kind,
              arp.host_capabilities_json AS profile_host_capabilities_json
         FROM agents a
         LEFT JOIN agent_versions av ON av.id = a.current_version_id AND av.space_id = a.space_id
         LEFT JOIN LATERAL (
           SELECT candidate.id, candidate.runtime_key,
                  candidate.model_provider_id, candidate.runtime_installation,
                  execution_host.kind AS execution_host_kind,
                  execution_host.capabilities_json AS host_capabilities_json
             FROM agent_runtime_profiles candidate
             LEFT JOIN hosts execution_host ON execution_host.id = candidate.execution_host_id
            WHERE candidate.space_id = a.space_id
              AND candidate.agent_id = a.id
              AND candidate.enabled = true
              AND candidate.is_default = true
            LIMIT 1
         ) arp ON true
        WHERE a.space_id = $1 AND a.id = $2`,
      [spaceId, agentId],
    );
    const row = agent.rows[0];
    const runtimeErrors: string[] = [];
    const runtimeWarnings: string[] = [];
    let runtimeKey: string | null = null;
    let riskLevel: string | null = null;
    let requiredSandboxLevel: string | null = null;
    let modelProviderId: string | null = null;
    let projectPreflight: Record<string, unknown> | null = null;

    if (!row) {
      runtimeErrors.push("Agent not found");
    } else {
      if (row.status !== "active") runtimeErrors.push(`Agent is not active (status=${row.status})`);
      if (!row.current_version_id) runtimeErrors.push("Agent has no current version");
      if (row.current_version_id && !row.version_id) runtimeErrors.push("Current AgentVersion not found");
      if (!row.runtime_profile_id || !row.profile_runtime_key) {
        runtimeErrors.push("Agent has no enabled default Runtime Profile");
      }

      runtimeKey = row.profile_runtime_key;
      riskLevel = normalizeRiskLevel(row.version_risk_level);
      const spec = runtimeKey ? runtimeAdapterSpec(runtimeKey) : null;
      requiredSandboxLevel = requiredSandboxFor(riskLevel, spec);
      if (!runtimeKey || !getAgentRuntimeDefinition(runtimeKey)) {
        runtimeErrors.push(`Unknown or non-ACP runtime '${runtimeKey ?? "(missing)"}'`);
      } else if (!spec || spec.implementation_status !== "implemented") {
        runtimeErrors.push(`Runtime '${runtimeKey}' is not implemented`);
      }
      if (requiredSandboxLevel === "one_shot_docker") {
        if (!spec?.sandbox.supports_one_shot_docker) {
          runtimeErrors.push(`Runtime adapter '${runtimeKey}' does not support one_shot_docker sandbox execution`);
        }
      }
      // Routing refuses a Server copy that is still installing or unhealthy, so
      // a preflight that ignores it reports `executable: true` for a fire that
      // then dies `route_no_candidate`. Same predicate, one owner.
      if (
        runtimeKey
        && row.runtime_profile_id
        && !isRuntimeInstallationReady({
          execution_host_kind: row.profile_execution_host_kind,
          host_capabilities_json: row.profile_host_capabilities_json,
          runtime_key: runtimeKey,
          runtime_installation: row.profile_runtime_installation,
        })
      ) {
        runtimeErrors.push(`Runtime '${runtimeKey}' is not installed and healthy on the Server Runtime yet`);
      }
      if (spec?.sandbox.requires_workspace_for_execution && !projectFolderId) {
        runtimeErrors.push(`Runtime adapter '${runtimeKey}' requires project_folder_id`);
      }
      if (
        spec?.sandbox.requires_file_access
        && (requiredSandboxLevel === "read_only" || requiredSandboxLevel === "worktree")
        && !projectFolderId
      ) {
        runtimeErrors.push("project_folder_id is required for worktree-level runs");
      }
      if (projectFolderId) {
        const folder = await db.query<{ id: string }>(
          `SELECT id FROM project_folders WHERE space_id = $1 AND id = $2`,
          [spaceId, projectFolderId],
        );
        if (!folder.rows[0]) runtimeErrors.push("Project Folder not found");
      }
      if (projectId) {
        const projectExists = await this.repo.projectInSpace(spaceId, projectId);
        const actorHasWriterAuthority = projectExists
          ? await this.repo.canWriteProject(spaceId, projectId, actorUserId)
          : false;
        projectPreflight = {
          id: projectId,
          exists: projectExists,
          actor_has_writer_authority: actorHasWriterAuthority,
        };
        if (!projectExists) {
          runtimeErrors.push("Project not found");
        } else if (!actorHasWriterAuthority) {
          runtimeErrors.push("Project writer authority is required");
        }
      }
      modelProviderId = row.profile_model_provider_id;
    }

    const registry = await loadActionRegistry();
    const policyChecks: Record<string, unknown>[] = [];
    const runtimeExecute = computeDecision(registry, {
      action: "runtime.execute",
      actor_type: "run",
      actor_id: null,
      space_id: spaceId,
      resource_space_id: spaceId,
      resource_type: "agent",
      resource_id: agentId,
      context: {
        trigger_origin: triggerOrigin,
        agent_status: row?.status,
        risk_level: riskLevel ?? "medium",
        runtime_key: runtimeKey,
      },
      force_record: false,
    }).decision;
    policyChecks.push(policyCheck("runtime.execute", runtimeExecute));

    if (modelProviderId) {
      const credential = computeDecision(registry, {
        action: "runtime.use_credential",
        actor_type: "run",
        actor_id: null,
        space_id: spaceId,
        resource_space_id: spaceId,
        resource_type: "model_provider",
        resource_id: modelProviderId,
        context: {
          trigger_origin: triggerOrigin,
          automation_pre_authorized: automationPreAuthorized,
        },
        force_record: false,
      }).decision;
      policyChecks.push(policyCheck("runtime.use_credential", credential));
    }

    for (const action of ["context.inject_memory", "context.render_for_runtime"]) {
      const decision = computeDecision(registry, {
        action,
        actor_type: "run",
        actor_id: null,
        space_id: spaceId,
        resource_space_id: spaceId,
        resource_type: action === "context.inject_memory" ? "memory" : "context",
        context: {
          trigger_origin: triggerOrigin,
          has_context_taint: false,
        },
        metadata_json: {
          project_folder_id: projectFolderId ?? null,
          runtime_key: runtimeKey,
        },
        force_record: false,
      }).decision;
      policyChecks.push(policyCheck(action, decision));
    }

    const policyErrors = policyChecks
      .filter((check) => check.allowed !== true)
      .map((check) => `${check.action}: ${check.decision} (${check.reason_code ?? "policy_denied"}) ${check.message ?? ""}`.trim());
    const snapshot = {
      executable: runtimeErrors.length === 0 && policyErrors.length === 0,
      runtime_preflight: {
        executable: runtimeErrors.length === 0,
        runtime_key: runtimeKey,
        risk_level: riskLevel,
        max_run_time_seconds: row?.max_run_time_seconds ?? null,
        required_sandbox_level: requiredSandboxLevel,
        project: projectPreflight,
        errors: runtimeErrors,
        warnings: runtimeWarnings,
      },
      policy_preflight: {
        executable: policyErrors.length === 0,
        checks: policyChecks,
        errors: policyErrors,
        warnings: [],
      },
    };
    if (!snapshot.executable) {
      throw new HttpError(422, `Preflight failed: ${[...runtimeErrors, ...policyErrors].join("; ")}`);
    }
    return snapshot;
  }

  private async runTargetPreflight(
    input: AutomationTargetPreflightInput,
  ): Promise<Record<string, unknown>> {
    return requireAutomationTargetHandler(input.targetType).preflight({
      config: this.config,
      repo: this.repo,
      host: this,
      input,
      db: this.configurationTransaction,
    });
  }

  async preflightAgentRun(
    input: AutomationTargetPreflightInput,
  ): Promise<Record<string, unknown>> {
    return this.runPreflight(
      input.spaceId,
      input.actorUserId,
      input.agentId,
      input.projectFolderId,
      input.projectId,
      input.automationPreAuthorized,
      input.triggerOrigin,
    );
  }

  async preflightWorkflow(
    input: AutomationTargetPreflightInput,
  ): Promise<Record<string, unknown>> {
    if (!this.config.databaseUrl) throw new HttpError(422, "workflow automations require a configured database");
    const target = workflowTargetFromConfig(input.configJson);
    const resolved = await resolveWorkflowTarget(this.configurationTransaction ?? getDbPool(this.config.databaseUrl), {
      spaceId: input.spaceId,
      userId: input.actorUserId,
      projectId: input.projectId,
      agentId: input.agentId,
      target,
    });
    const agentSnapshot = await this.runPreflight(
      input.spaceId,
      input.actorUserId,
      input.agentId,
      input.projectFolderId,
      input.projectId,
      input.automationPreAuthorized,
      input.triggerOrigin,
    );
    return {
      ...agentSnapshot,
      target_type: AUTOMATION_TARGET_WORKFLOW,
      workflow_preflight: {
        executable: true,
        workflow_asset_key: target.workflowAssetKey,
        workflow_resolution: target.resolution,
        resolved_workflow_version_id: resolved.versionId,
        resolution_trace: resolved.resolutionTrace,
        input_json: target.inputJson,
      },
    };
  }
}

interface WorkflowAutomationTarget {
  workflowAssetKey: string;
  resolution: "pin" | "follow";
  workflowVersionId: string | null;
  inputJson: Record<string, unknown>;
}

interface ResolvedWorkflowTarget {
  versionId: string;
  contentJson: unknown;
  resolutionTrace: string[];
}
function isUnattendedTrigger(triggerType: string): boolean {
  return triggerType === "schedule";
}

async function automationTargetType(
  configJson: Record<string, unknown> | null | undefined,
): Promise<AutomationTargetType> {
  const raw = nonBlankString(objectValue(configJson).target_type) ?? AUTOMATION_TARGET_AGENT_RUN;
  if (!await loadAutomationTargetDefinition(raw)) {
    throw new HttpError(422, `Unsupported automation target_type ${JSON.stringify(raw)}`);
  }
  return raw as AutomationTargetType;
}

async function assertUserSelectableTarget(targetType: AutomationTargetType): Promise<void> {
  const definition = await loadAutomationTargetDefinition(targetType);
  if (!definition?.user_selectable) {
    throw new HttpError(422, `Automation target '${targetType}' is not user-selectable`);
  }
}

async function normalizeWorkflowConfig(
  configJson: Record<string, unknown>,
  input: {
    targetType: AutomationTargetType;
    triggerType: string;
    spaceId: string;
    userId: string;
    agentId: string;
    projectId: string | null | undefined;
    databaseUrl?: string | null;
    db?: Queryable;
  },
): Promise<Record<string, unknown>> {
  if (input.targetType !== AUTOMATION_TARGET_WORKFLOW) return configJson;
  const target = workflowTargetFromConfig(configJson);
  if (input.triggerType === "schedule" && target.resolution === "follow") {
    throw new HttpError(422, "Scheduled workflow automations must use workflow_resolution='pin'");
  }
  if (target.resolution === "follow") return configJson;
  if (!input.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required for workflow automations");
  const resolved = await resolveWorkflowTarget(input.db ?? getDbPool(input.databaseUrl), {
    spaceId: input.spaceId,
    userId: input.userId,
    projectId: input.projectId,
    agentId: input.agentId,
    target,
  });
  return {
    ...configJson,
    workflow_version_id: resolved.versionId,
    workflow_resolution: "pin",
  };
}

function workflowTargetFromConfig(configJson: Record<string, unknown> | null | undefined): WorkflowAutomationTarget {
  const config = objectValue(configJson);
  const workflowAssetKey = nonBlankString(config.workflow_asset_key);
  if (!workflowAssetKey) throw new HttpError(422, "workflow automation requires config_json.workflow_asset_key");
  const resolution = config.workflow_resolution;
  if (resolution !== "pin" && resolution !== "follow") {
    throw new HttpError(422, "workflow automation requires workflow_resolution='pin' or 'follow'");
  }
  const workflowVersionId = nonBlankString(config.workflow_version_id);
  if (resolution === "pin" && config.workflow_version_id !== undefined && !workflowVersionId) {
    throw new HttpError(422, "workflow_version_id must be a non-empty string when provided");
  }
  const rawInput = config.input_json;
  if (rawInput !== undefined && (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput))) {
    throw new HttpError(422, "config_json.input_json must be an object");
  }
  return {
    workflowAssetKey,
    resolution,
    workflowVersionId,
    inputJson: (rawInput as Record<string, unknown> | undefined) ?? {},
  };
}

async function resolveWorkflowTarget(
  db: Queryable,
  input: {
    spaceId: string;
    userId: string;
    projectId: string | null | undefined;
    agentId: string | null | undefined;
    target: WorkflowAutomationTarget;
  },
): Promise<ResolvedWorkflowTarget> {
  const resolved = await resolveEvolvableAssetVersion(db, {
    spaceId: input.spaceId,
    userId: input.userId,
    projectId: input.projectId,
    agentId: input.agentId,
    assetKey: input.target.workflowAssetKey,
    assetType: "workflow_template",
    explicitVersionId: input.target.resolution === "pin" ? input.target.workflowVersionId : null,
    // A personal Automation's work is its owner's alone (only they configure and fire it), so it may use their own
    // Workflow or their user pin; a Project-bound one resolves only what the Project's writers share.
    userPinWhereAllowed: !input.projectId,
  });
  return {
    versionId: resolved.versionId,
    contentJson: resolved.contentJson,
    resolutionTrace: resolved.resolutionTrace,
  };
}

function automationConfiguredPrompt(configJson: Record<string, unknown> | null | undefined): string | null {
  return nonBlankString(objectValue(configJson).prompt);
}

function rejectExtraKeys(body: Record<string, unknown>, allowed: Set<string>): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new HttpError(422, `Unsupported field ${JSON.stringify(key)}`);
  }
}

function requiredString(value: unknown, field: string, maxLength?: number): string {
  if (typeof value !== "string" || value.length < 1) {
    throw new HttpError(422, `${field} must be a non-empty string`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw new HttpError(422, `${field} exceeds maximum length of ${maxLength}`);
  }
  return value;
}

function optionalString(value: unknown, field: string, maxLength?: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(422, `${field} must be a string`);
  if (value.length < 1) throw new HttpError(422, `${field} must not be empty`);
  if (maxLength !== undefined && value.length > maxLength) {
    throw new HttpError(422, `${field} exceeds maximum length of ${maxLength}`);
  }
  return value;
}

function optionalNullableString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new HttpError(422, `${field} must be a string`);
  return value;
}

function validateConfigJson(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "config_json must be an object");
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new HttpError(422, "config_json must be JSON serializable");
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_CONFIG_JSON_BYTES) {
    throw new HttpError(422, `config_json exceeds maximum serialized size of ${MAX_CONFIG_JSON_BYTES} bytes`);
  }
  walkConfigJson(value, 1);
  return value as Record<string, unknown>;
}

/**
 * Applies Always-on defaults (hourly cron, observe-only) on top of whatever
 * the caller supplied, then validates through the same `config_json` guard
 * as every other Automation. `admissionPolicy()` in
 * `autonomy/automationTarget.ts` separately validates budget completeness at
 * preflight time when launch mode is requested; this only shapes the input
 * and defaults, it does not duplicate that validation.
 */
function buildAutonomyConfigJson(body: Record<string, unknown>): Record<string, unknown> {
  const observeOnly = body.observe_only === undefined ? true : requiredBoolean(body.observe_only, "observe_only");
  const budget = body.autonomy_budget;
  if (budget !== undefined && (budget === null || typeof budget !== "object" || Array.isArray(budget))) {
    throw new HttpError(422, "autonomy_budget must be an object");
  }
  if (!observeOnly && budget === undefined) {
    throw new HttpError(422, "autonomy_budget is required when observe_only is false");
  }
  const projectIds = body.project_ids;
  if (projectIds !== undefined && !isStringArray(projectIds)) {
    throw new HttpError(422, "project_ids must be an array of strings");
  }
  const runtimeProfileId = optionalString(body.runtime_profile_id, "runtime_profile_id");
  return validateConfigJson({
    target_type: AUTOMATION_TARGET_AUTONOMOUS_TICK,
    observe_only: observeOnly,
    ...(budget !== undefined ? { autonomy_budget: budget } : {}),
    ...(projectIds !== undefined ? { project_ids: projectIds } : {}),
    ...(runtimeProfileId ? { runtime_profile_id: runtimeProfileId } : {}),
    cron: optionalString(body.cron, "cron") ?? DEFAULT_AUTONOMY_CRON,
    timezone: optionalString(body.timezone, "timezone") ?? "UTC",
  });
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new HttpError(422, `${field} must be a boolean`);
  return value;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function walkConfigJson(value: unknown, depth: number): void {
  if (depth > MAX_CONFIG_DEPTH) {
    throw new HttpError(422, `config_json exceeds maximum depth of ${MAX_CONFIG_DEPTH}`);
  }
  if (Array.isArray(value)) {
    for (const item of value) walkConfigJson(item, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (isForbiddenConfigKey(key)) {
        throw new HttpError(422, `config_json contains forbidden key ${JSON.stringify(key)}`);
      }
      walkConfigJson(child, depth + 1);
    }
    return;
  }
  if (typeof value === "string" && value.length > MAX_CONFIG_STRING_LENGTH) {
    throw new HttpError(422, `config_json string exceeds maximum length of ${MAX_CONFIG_STRING_LENGTH}`);
  }
}

function isForbiddenConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, "");
  if (FORBIDDEN_CONFIG_KEYS.has(lower) || FORBIDDEN_COMPACT_CONFIG_KEYS.has(compact)) {
    return true;
  }
  if (compact.endsWith("token") && compact !== "maxtoken") return true;
  return (
    compact.includes("secret") ||
    compact.includes("password") ||
    compact.includes("credential")
  );
}

function normalizeRiskLevel(value: unknown): string {
  return typeof value === "string" && VALID_RISK_LEVELS.has(value) ? value : "medium";
}

function runtimeAdapterSpec(runtimeKey: string | null) {
  if (!runtimeKey) return null;
  return getRuntimeAdapterSpec(runtimeKey);
}

function requiredSandboxFor(
  riskLevel: string,
  spec: ReturnType<typeof runtimeAdapterSpec>,
): string {
  if (riskLevel === "critical") return "one_shot_docker";
  if (riskLevel === "high") return "worktree";
  if (spec?.sandbox.requires_file_access) return "read_only";
  return "none";
}

function policyCheck(action: string, decision: {
  decision: string;
  message?: string | null;
  reason_code?: string | null;
  policy_rule_id?: string | null;
  audit_code?: string | null;
}): Record<string, unknown> {
  return {
    action,
    decision: decision.decision,
    allowed: decision.decision === "allow",
    reason_code: decision.reason_code ?? null,
    policy_rule_id: decision.policy_rule_id ?? null,
    audit_code: decision.audit_code ?? null,
    message: decision.message ?? null,
  };
}

export { automationToOut };

/** A fixed code for a fire refusal (never its message), routed and timed as the item's open failure. */
function isWorkRefusal(error: HttpError): boolean {
  const code = (error.responseBody as { code?: unknown } | undefined)?.code;
  return error.statusCode === 409 && typeof code === "string" && code.startsWith("work_");
}

function automationFailureCode(error: unknown): string {
  const status = error instanceof HttpError ? error.statusCode : 500;
  if (error instanceof HttpError && isWorkRefusal(error)) return "automation_authority_changed";
  const text = error instanceof Error ? error.message.toLowerCase() : "";
  return /preflight|runtime|host|model|provider|budget|quota/.test(text) ? "automation_execution_unavailable"
    : /credential|grant|token/.test(text) ? "automation_credential_unavailable"
    : status === 403 || status === 404 ? "automation_authority_changed" : status === 422 ? "automation_config_invalid" : "automation_fire_failed";
}

async function routeAutomationFailure(db: Queryable, auto: AutomationRow, error: unknown): Promise<void> {
  const code = automationFailureCode(error);
  // Timed from the failure itself (`work_failure_states`), not from the owner's alert, which they may have closed.
  const { recordWorkFailure } = await import("../access/workRuns.js");
  await recordWorkFailure(db, { spaceId: auto.space_id, category: "automation", itemId: auto.id, code });
}
