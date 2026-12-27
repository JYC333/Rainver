import { createHash } from "node:crypto";
import { WORK_DOC_AGENT_MODEL_MAX, type RuntimeSessionConfigOption, type RuntimeSessionConfigSelection, type WorkDocAgentBilling, type WorkDocAgentModelDto, type WorkDocAgentOptionDto, type WorkDocAgentProblem, type WorkDocAgentRuntimeDto, type WorkDocExecutorProblem } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { canReadAgent } from "../agents/agentAccess.js";
import { PgProjectAgentRepository } from "../projects/projectAgents.js";
import { listedNativeModels, normalizeHostCapabilities } from "../hosts/capabilities.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { readOnlyWorkspaceHostRefusal } from "../runs/workspaceAccessPolicy.js";
import { PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { hostInstallationAvailability } from "../sessions/executionRuntimeAvailability.js";
import { isSwitchableModelChoiceValue } from "../sessions/observedSessionOptions.js";
import { nativeProfileFingerprint } from "../sources/goals/nativeRoute.js";
import { resolveAgentPromptEgressDestination } from "../sources/sourcePromptEgress.js";
import { resolveWorkDocsProvider, settingsAgentModel, settingsExecutor, type WorkDocSettingsRow, type WorkDocsProvider } from "./settings.js";

/** The chosen Agent, resolved for one person: what the Run freezes. */
export interface WorkDocsAgent {
  agentId: string;
  profileId: string;
  profileHash: string;
  /** The model chosen for organising, as that runtime's session option; null follows the Agent's default. */
  model: RuntimeSessionConfigSelection | null;
}

type ModelSelect = Extract<RuntimeSessionConfigOption, { type: "select" }>;

/**
 * The models a runtime offers for one Profile, as a conversation lists them: what its Host last reported for a
 * runtime on its own login, or the bound provider's own models. `default` is not one of them: leaving the choice to
 * the Agent is having none.
 */
function modelsOffered(options: readonly RuntimeSessionConfigOption[] | undefined): { option: ModelSelect; models: WorkDocAgentModelDto[] } | null {
  const option = options?.find((candidate): candidate is ModelSelect => candidate.category === "model" && candidate.type === "select");
  if (!option) return null;
  const models = new Map<string, WorkDocAgentModelDto>();
  for (const choice of option.options) {
    const value = choice.value;
    if (!value.trim() || value !== value.trim() || value.length > WORK_DOC_AGENT_MODEL_MAX || !isSwitchableModelChoiceValue(value) || models.has(value)) continue;
    models.set(value, { value, name: choice.name?.trim() || value, group: choice.group?.trim() || null });
  }
  return models.size ? { option, models: [...models.values()] } : null;
}

/** What a chosen model belongs to: the runtime, its backend and provider, and its Host. On any other it is not the same choice, whatever its name. */
const modelBinding = (profile: { runtime_key: string; backend_mode: string; model_provider_id: string | null }, hostId: string): string =>
  createHash("sha256").update(JSON.stringify([profile.runtime_key, profile.backend_mode, profile.model_provider_id, hostId])).digest("hex");

interface RuntimeOnHost { backend_mode: "runtime_native" | "model_provider"; runtime_key: string; runtime_installation: string | null; capabilities_json: unknown }

const installationOf = (profile: RuntimeOnHost) => normalizeHostCapabilities(profile.capabilities_json).installations[profile.runtime_key]
  ?.find(copy => copy.id === profile.runtime_installation) ?? null;

/**
 * Whether a runtime on its own login has something to answer with: the rule a
 * conversation applies (signed in, not reported, or a session it opens without
 * signing in), and for a version that keeps its accounts from Agents, a model
 * it lists without one, as the source trial requires. A Profile bound to an
 * API provider does not depend on the Host's login.
 */
function nativeLoginUsable(profile: RuntimeOnHost): boolean {
  if (profile.backend_mode === "model_provider") return true;
  if (!hostInstallationAvailability(profile, profile.runtime_key, profile.runtime_installation, profile.backend_mode).usable) return false;
  const copy = installationOf(profile);
  return copy?.login_unshareable !== true || listedNativeModels(copy.options).length > 0;
}

/** What it runs on, never claiming an account the Host did not report. */
function billingOf(profile: RuntimeOnHost): WorkDocAgentBilling {
  if (profile.backend_mode === "model_provider") return "provider";
  const copy = installationOf(profile);
  if (copy?.login_unshareable) return "login_unshared";
  return copy?.logged_in === true ? "login" : copy?.logged_in === false ? "login_none" : "login_unknown";
}

export interface WorkDocsAgentCheck {
  /** What the person may see of it: null when they do not read the Agent or its Profile is gone. */
  view: WorkDocAgentRuntimeDto | null;
  problem: WorkDocAgentProblem | null;
  /** Set only when nothing stands in the way. */
  agent: WorkDocsAgent | null;
  /** What this person may choose from; empty when the runtime offers no choice or is not theirs to use. */
  models: WorkDocAgentModelDto[];
  /** What a model chosen now belongs to (`settingsAgentModel`). */
  binding: string | null;
}

/**
 * Whether one person may have this Agent, on this runtime Profile, organise the
 * Project now. The Agent is an active one of the Project's own Agent list that
 * they read; the runtime follows the conversation rules (a paired machine only
 * for its owner, so nobody spends another person's login), its Host is online,
 * a runtime on its own login has one to use (or works without), the Host can confine a Run to read-only, and the Space lets content reach where
 * that runtime sends it. Anything missing is a stated problem: no other Agent,
 * Profile or provider is looked for.
 *
 * `model` is the one chosen for organising, with what it was chosen on
 * (`binding`, when it was saved before): it must still be one this runtime
 * offers, on the same runtime, provider and Host. No other model stands in.
 */
export async function checkWorkDocsAgent(db: Queryable, input: {
  spaceId: string; projectId: string; userId: string; agentId: string; profileId: string; model?: { value: string; binding?: string } | null; lock?: boolean;
}): Promise<WorkDocsAgentCheck> {
  const identity = { spaceId: input.spaceId, userId: input.userId };
  const unavailable = { view: null, problem: "agent_unavailable" as const, agent: null, models: [], binding: null };
  const agent = (await db.query<{ name: string }>(
    `SELECT name FROM agents WHERE space_id=$1 AND id=$2 AND status='active' AND agent_kind='standard'${input.lock ? " FOR SHARE" : ""}`,
    [input.spaceId, input.agentId],
  )).rows[0];
  if (!agent || !await canReadAgent(db, identity, input.agentId)) return unavailable;
  if (!await new PgProjectAgentRepository(db).projectUsesAgent({ spaceId: input.spaceId, projectId: input.projectId, agentId: input.agentId, lock: input.lock })) return unavailable;
  if (input.lock) await db.query(`SELECT id FROM agent_runtime_profiles WHERE space_id=$1 AND id=$2 AND agent_id=$3 FOR SHARE`, [input.spaceId, input.profileId, input.agentId]);
  // "room-runtime": the runtime without its Location. This Run gets its own empty directory, never a Project Folder.
  const [option] = await new PgConversationBackendRepository(db).listOptions(input.spaceId, input.userId, input.agentId, input.projectId, "room-runtime", input.profileId);
  if (!option?.host_bound || !option.host_id) return unavailable;
  const profile = (await db.query<RuntimeOnHost & { model_provider_id: string | null; kind: string }>(
    `SELECT p.backend_mode, p.model_provider_id, p.runtime_key, p.runtime_installation, h.kind, h.capabilities_json FROM agent_runtime_profiles p JOIN hosts h ON h.id=p.execution_host_id WHERE p.space_id=$1 AND p.id=$2`,
    [input.spaceId, input.profileId],
  )).rows[0];
  if (!profile) return unavailable;
  const problem = async (): Promise<WorkDocAgentProblem | null> => {
    if (!option.host_owner_is_me) return "agent_host_owner_only";
    if (!option.host_online) return "agent_offline";
    if (option.usable === false) return "agent_runtime_unavailable";
    if (!nativeLoginUsable(profile)) return "agent_login_required";
    if (readOnlyWorkspaceHostRefusal("read", option.runtime_key, profile.kind, profile.capabilities_json)) return "agent_isolation_unsupported";
    if (!(await readSpaceRetrievalSettings(db, input.spaceId)).externalEgressEnabled
      && await resolveAgentPromptEgressDestination(db, input.spaceId, input.agentId, input.profileId, input.model?.value) === "external_provider") return "agent_egress_disabled";
    return null;
  };
  const offered = option.host_owner_is_me ? modelsOffered(option.session_config_options) : null;
  const binding = modelBinding(profile, option.host_id);
  const chosen = input.model ?? null;
  const selected = chosen && (!chosen.binding || chosen.binding === binding) ? offered?.models.find(model => model.value === chosen.value) : undefined;
  let found = await problem();
  // Asked of the last report too while its Host is offline: a choice that is gone will not come back by waiting.
  if (chosen && !selected && (found === null || found === "agent_offline")) found = "agent_model_unavailable";
  const view: WorkDocAgentRuntimeDto = {
    agent_id: input.agentId, runtime_profile_id: input.profileId, agent_name: agent.name, profile_name: option.name, runtime_name: option.runtime_name ?? option.runtime_key ?? "",
    model_name: option.model_name ?? null, host_name: option.host_name ?? null,
    billing: option.host_owner_is_me || profile.backend_mode === "model_provider" ? billingOf(profile) : "login_unknown", problem: found,
  };
  const choice = { models: offered?.models ?? [], binding };
  if (found) return { view, problem: found, agent: null, ...choice };
  const model: RuntimeSessionConfigSelection | null = selected && offered ? { id: offered.option.id, type: "select", value: selected.value, category: offered.option.category } : null;
  return { view, problem: null, agent: { agentId: input.agentId, profileId: input.profileId, profileHash: await nativeProfileFingerprint(db, input.profileId), model }, ...choice };
}

export type WorkDocsExecution = { kind: "api"; provider: WorkDocsProvider } | { kind: "agent"; agent: WorkDocsAgent };

/** What a job of this Project runs on for this requester: exactly the saved choice, or why it cannot. */
export async function resolveWorkDocsExecution(db: Queryable, settings: WorkDocSettingsRow, requesterUserId: string, options: { lock?: boolean } = {}): Promise<
  { ok: true; execution: WorkDocsExecution } | { ok: false; problem: WorkDocExecutorProblem }
> {
  const choice = settingsExecutor(settings);
  if (choice.kind === "api") {
    const provider = await resolveWorkDocsProvider(db, settings);
    return provider.ok ? { ok: true, execution: { kind: "api", provider: provider.provider } } : provider;
  }
  const check = await checkWorkDocsAgent(db, {
    spaceId: settings.space_id, projectId: settings.project_id, userId: requesterUserId, agentId: choice.agent_id, profileId: choice.runtime_profile_id,
    model: settingsAgentModel(settings), lock: options.lock,
  });
  return check.agent ? { ok: true, execution: { kind: "agent", agent: check.agent } } : { ok: false, problem: check.problem ?? "agent_unavailable" };
}

/** Every runtime of the Project's Agents this person reads, each with whether it can organise for them now and on which models. */
export async function listWorkDocsAgents(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<WorkDocAgentOptionDto[]> {
  const profiles = (await db.query<{ agent_id: string; profile_id: string }>(
    `SELECT a.id AS agent_id, p.id AS profile_id
       FROM project_agent_links link
       JOIN agents a ON a.id=link.agent_id AND a.space_id=link.space_id AND a.status='active' AND a.agent_kind='standard'
       JOIN agent_runtime_profiles p ON p.agent_id=a.id AND p.space_id=a.space_id AND p.enabled=true
      WHERE link.space_id=$1 AND link.project_id=$2 AND link.status='active'
      ORDER BY a.name, a.id, p.is_default DESC, p.created_at, p.id LIMIT 200`,
    [spaceId, projectId],
  )).rows;
  const views: WorkDocAgentOptionDto[] = [];
  for (const row of profiles) {
    const { view, models } = await checkWorkDocsAgent(db, { spaceId, projectId, userId, agentId: row.agent_id, profileId: row.profile_id });
    if (view) views.push({ ...view, models });
  }
  return views;
}
