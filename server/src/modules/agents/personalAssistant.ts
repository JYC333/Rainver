import { createHash } from "node:crypto";
import type { ConversationInputPart, WechatReplyModel, WechatReplyModelOption } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { PgAgentRepository } from "./repository.js";
import { queuePersonalAssistantTurn } from "./chatOperations.js";
import { SpaceAssistantService } from "./spaceAssistantService.js";
import { installationFreeModels } from "../sessions/providerConversationModels.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { PgSessionRepository } from "../sessions/repository.js";
import type { RunRecord } from "../runs/repository.js";
import { wechatProviderOption } from "../notifications/wechatProviderOption.js";
import { lockPersonalAssistant, PERSONAL_CONTEXT_MARKED_SQL, retireStaleModelContext } from "./personalModelSources.js";

export type StoredWechatReplyModel = WechatReplyModel
  | { mode: "api"; provider_id: string; model: string; fallback: boolean };

type Choice = WechatReplyModelOption & { providerId: string | null; modelOptionId: string | null };

export async function personalAssistantSpace(db: Queryable, userId: string) {
  return (await db.query<{ id: string }>(
    `SELECT s.id FROM spaces s JOIN users u ON u.id=s.created_by_user_id
       JOIN space_memberships m ON m.space_id=s.id AND m.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND m.status='active' AND s.type='personal'
      ORDER BY s.created_at,s.id LIMIT 1`, [userId],
  )).rows[0]?.id ?? null;
}

export async function isPersonalAssistantWebRun(db: Queryable, run: RunRecord) {
  const userId = run.instructed_by_user_id;
  const override = run.model_override_json as { wechat_personal_reply?: boolean; wechat_reply?: boolean } | null;
  return !!userId && override?.wechat_personal_reply === true && override.wechat_reply !== true
    && run.visibility === "private" && !run.project_id && !!run.session_id
    && run.owner_user_id === userId && await personalAssistantSpace(db, userId) === run.space_id
    && !!await new PgSessionRepository(db).getWechatPersonalSession(run.space_id, userId, run.session_id)
    && (await new PgAgentRepository(db).getSystemAssistantInTransaction(db, run.space_id, null, userId))?.id === run.agent_id;
}

export async function personalAssistantChoices(db: Queryable, config: ServerConfig, userId: string, provision = false) {
  const spaceId = await personalAssistantSpace(db, userId);
  if (!spaceId) return null;
  const identity = { spaceId, userId };
  const existing = await new PgAgentRepository(db).getSystemAssistantInTransaction(db, spaceId, null, userId);
  const assistant = existing ?? (provision ? await new SpaceAssistantService(db, db).ensureForRoomCreator(
    identity, await SpaceAssistantService.prepareForRoomCreator(db, config, identity),
  ) : null);
  if (!assistant) return null;
  const choices: Choice[] = [];
  const options = await new PgConversationBackendRepository(db).listOptions(spaceId, userId, assistant.id);
  for (const option of options) {
    if (!option.usable || !option.host_id || option.workspace_mode !== "managed") continue;
    const profile = (await db.query<{ model_provider_id: string | null }>(
      "SELECT model_provider_id FROM agent_runtime_profiles WHERE id=$1", [option.runtime_profile_id],
    )).rows[0];
    if (profile?.model_provider_id) {
      if (option.runtime_key !== "opencode") continue;
      const provider = await wechatProviderOption(db, config, userId, spaceId, {
        providerId: profile.model_provider_id, hostId: option.host_id, runtimeKey: option.runtime_key, modelName: option.model_name ?? null,
      });
      if (provider) choices.push({
        mode: "cli", id: option.runtime_profile_id, name: option.name, models: provider.models,
        free_model_ids: [], providerId: profile.model_provider_id, modelOptionId: null,
      });
      continue;
    }
    const model = option.session_config_options?.find(item => item.category === "model" && item.type === "select");
    if (model?.type !== "select") continue;
    const models = model.options.filter(item => item.value !== "default");
    // Free candidates come only from the built-in Server Host's OpenCode copy,
    // priced by that copy itself and offered by this profile's model select.
    const server = option.runtime_key === "opencode" && option.runtime_installation ? (await db.query<{ capabilities_json: unknown }>(
      "SELECT capabilities_json FROM hosts WHERE id=$1 AND kind='server'", [option.host_id],
    )).rows[0] : undefined;
    const offered = new Set(models.map(item => item.value));
    const free = server && option.runtime_installation
      ? installationFreeModels(server.capabilities_json, option.runtime_installation).models
        .map(item => item.value).filter(value => offered.has(value))
      : [];
    choices.push({
      mode: "cli" as const, id: option.runtime_profile_id, name: option.name,
      models: models.map(item => ({ id: item.value, name: item.name ?? item.value })),
      free_model_ids: free, modelOptionId: model.id, providerId: null,
    });
  }
  return { ...identity, agentId: assistant.id, choices };
}

export function normalizeWechatReplyModel(selection: StoredWechatReplyModel, choices: Choice[]): WechatReplyModel {
  if (selection.mode === "automatic") return selection;
  if (selection.mode === "cli") return selection;
  if (selection.mode === "api") {
    const choice = choices.find(option => option.providerId === selection.provider_id
      && option.models.some(model => model.id === selection.model));
    if (choice) return { mode: "cli", runtime_profile_id: choice.id, model: selection.model, fallback: false };
  }
  return { mode: "automatic" };
}

export function personalCandidates(
  target: NonNullable<Awaited<ReturnType<typeof personalAssistantChoices>>>,
  selection: WechatReplyModel,
) {
  const automatic = target.choices.find(option => option.free_model_ids.length > 0);
  const preferred = selection.mode === "cli"
    ? target.choices.find(option => option.id === selection.runtime_profile_id
      && option.models.some(model => model.id === selection.model))
    : undefined;
  if (preferred && selection.mode === "cli") {
    return {
      choice: preferred,
      model: selection.model,
      alternatives: selection.fallback ? preferred.free_model_ids.filter(id => id !== selection.model) : [],
    };
  }
  if (selection.mode === "cli" && !selection.fallback) return null;
  const choice = selection.mode === "cli"
    ? target.choices.find(option => option.id === selection.runtime_profile_id && option.free_model_ids.length > 0) ?? automatic
    : automatic;
  if (!choice) return null;
  const [model, ...alternatives] = choice.free_model_ids;
  return model ? { choice, model, alternatives } : null;
}

export { lockPersonalAssistant };

export async function personalAssistantSession(db: Queryable, userId: string, sessionId?: string, invalidTargetStatus = 404) {
  const spaceId = await personalAssistantSpace(db, userId);
  if (!spaceId) throw new HttpError(404, "Personal Space unavailable");
  const session = await new PgSessionRepository(db).getWechatPersonalSession(spaceId, userId, sessionId);
  if (sessionId && !session) throw new HttpError(invalidTargetStatus, "Conversation unavailable");
  return session;
}

async function personalAssistantRequest(db: Queryable, session: NonNullable<PersonalSession>, userId: string, requestId: string) {
  return (await db.query<{ run_id: string | null; content: string; input_fingerprint: string | null }>(
    `SELECT run_id,content,metadata_json->>'personal_input_fingerprint' AS input_fingerprint
     FROM messages WHERE session_id=$1 AND space_id=$2 AND user_id=$3
       AND role='user' AND metadata_json->>'personal_request_id'=$4`,
    [session.id, session.space_id, userId, requestId],
  )).rows[0];
}

export class PersonalAssistantWebOnlyError extends Error {}

export async function queuePersonalAssistantText(
  db: Queryable, config: ServerConfig, userId: string, text: string,
  options: { sessionId?: string; requestId?: string; hostId?: string; wechat?: boolean; inputParts?: ConversationInputPart[] } = {},
) {
  await lockPersonalAssistant(db, userId);
  if (options.wechat && options.sessionId) throw new PersonalAssistantWebOnlyError();
  const existing = await personalAssistantSession(db, userId, options.sessionId, 422);
  if (options.wechat && existing && (await db.query(
    `SELECT 1 FROM sessions WHERE id=$1 AND ${PERSONAL_CONTEXT_MARKED_SQL}`,
    [existing.id],
  )).rows.length) throw new PersonalAssistantWebOnlyError();
  const inputFingerprint = options.inputParts?.length
    ? createHash("sha256").update(JSON.stringify(options.inputParts)).digest("hex")
    : undefined;
  if (existing && options.requestId) {
    const prior = await personalAssistantRequest(db, existing, userId, options.requestId);
    if (prior) {
      if (!prior.run_id || prior.content !== text || prior.input_fingerprint !== (inputFingerprint ?? null)) throw new HttpError(409, "This request already contains a different message");
      return { run_id: prior.run_id, session_id: existing.id };
    }
  }
  const selection = await personalAssistantModel(db, userId, options.sessionId ? await personalAssistantSession(db, userId) : existing);
  const personalSpaceId = await personalAssistantSpace(db, userId);

  const target = await personalAssistantChoices(db, config, userId, true);
  const candidate = target && personalCandidates(target, normalizeWechatReplyModel(selection, target.choices));
  if (!target || !candidate) return null;
  if (options.hostId && !(await db.query(
    "SELECT 1 FROM agent_runtime_profiles WHERE id=$1 AND execution_host_id=$2 FOR SHARE",
    [candidate.choice.id, options.hostId])).rowCount) throw new HttpError(409, "The Assistant model must stay on the conversation Host");
  // Before this turn is queued and its dispatch takes the thread: a model
  // context holding rows that may no longer reach the model is not resumed.
  // A turn still running holds the thread, and this turn is refused as busy.
  if (existing && personalSpaceId) await retireStaleModelContext(db, {
    userId, personalSpaceId, spaceId: existing.space_id, sessionId: existing.id, agentId: target.agentId, config,
  });
  const session = existing ?? await createPersonalAssistantSession(db, target.spaceId, userId);
  const turn = await queuePersonalAssistantTurn(db, config, {
    spaceId: target.spaceId, userId, sessionId: session.id, agentId: target.agentId, message: text,
    runtimeProfileId: candidate.choice.id,
    providerId: candidate.choice.providerId,
    model: candidate.model,
    sessionConfig: candidate.choice.modelOptionId
      ? [{ id: candidate.choice.modelOptionId, category: "model", type: "select", value: candidate.model }] : [],
    alternatives: candidate.alternatives,
    requestId: options.requestId, wechat: options.wechat, inputParts: options.inputParts, inputFingerprint,
  });
  return turn;
}

type PersonalSession = Awaited<ReturnType<typeof personalAssistantSession>>;

export async function personalAssistantModel(db: Queryable, userId: string, session: PersonalSession) {
  const saved = session && (await db.query<{ selection: StoredWechatReplyModel | null }>(
    "SELECT metadata_json->'personal_reply_model' AS selection FROM sessions WHERE id=$1 AND space_id=$2 AND user_id=$3",
    [session.id, session.space_id, userId],
  )).rows[0]?.selection;
  if (saved) return saved;
  const connector = (await db.query<{ home_reply_model: StoredWechatReplyModel }>(
    "SELECT home_reply_model FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat'", [userId],
  )).rows[0];
  return connector?.home_reply_model ?? { mode: "automatic" as const };
}

export async function savePersonalAssistantModel(
  db: Queryable, userId: string, session: NonNullable<PersonalSession>, selection: WechatReplyModel,
) {
  await db.query(
    `UPDATE sessions SET metadata_json=jsonb_set(metadata_json,'{personal_reply_model}',$4::jsonb)
      WHERE id=$1 AND space_id=$2 AND user_id=$3`,
    [session.id, session.space_id, userId, JSON.stringify(selection)],
  );
}

export function createPersonalAssistantSession(db: Queryable, spaceId: string, userId: string) {
  // Keep the deployed marker so existing history, finalizers and list exclusions
  // continue to recognize the same Session throughout the rollout.
  return new PgSessionRepository(db).createSession(spaceId, userId, {
    title: "Rainver 个人助理", metadata: { wechat_personal: true },
  });
}

/** Both channel adapters save the same account preference under the account lock. */
export async function personalAssistantModels(
  db: Queryable, config: ServerConfig, userId: string, selection?: WechatReplyModel,
) {
  const target = await personalAssistantChoices(db, config, userId, selection !== undefined);
  const session = await personalAssistantSession(db, userId);
  if (selection) {
    if (!target || (selection.mode === "cli" && !personalCandidates(target, { ...selection, fallback: false }))) {
      throw new HttpError(422, "This model is unavailable for the personal assistant");
    }
    await savePersonalAssistantModel(db, userId,
      session ?? await createPersonalAssistantSession(db, target.spaceId, userId), selection);
  }
  return {
    selection: selection ?? normalizeWechatReplyModel(await personalAssistantModel(db, userId, session), target?.choices ?? []),
    ready: !!target,
    options: target?.choices.map(({ modelOptionId, providerId, ...option }) => option) ?? [],
  };
}
