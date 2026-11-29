import type { WechatReplyModel, WechatReplyModelOption } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { PgAgentRepository } from "../agents/repository.js";
import { queueWechatPersonalTurn } from "../agents/chatOperations.js";
import { SpaceAssistantService } from "../agents/spaceAssistantService.js";
import { freeOpenCodeModelIds } from "../providers/invocation/piAiChat.js";
import { type Queryable } from "../routeUtils/common.js";
import { PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { wechatProviderOption } from "./wechatProviderOption.js";

export type StoredWechatReplyModel = WechatReplyModel
  | { mode: "api"; provider_id: string; model: string; fallback: boolean };

type Choice = WechatReplyModelOption & { providerId: string | null; modelOptionId: string | null };

export async function wechatPersonalSpace(db: Queryable, userId: string) {
  return (await db.query<{ id: string }>(
    `SELECT s.id FROM spaces s JOIN users u ON u.id=s.created_by_user_id
       JOIN space_memberships m ON m.space_id=s.id AND m.user_id=u.id
      WHERE u.id=$1 AND u.status='active' AND m.status='active' AND s.type='personal'
      ORDER BY s.created_at,s.id LIMIT 1`, [userId],
  )).rows[0]?.id ?? null;
}

export async function wechatPersonalChoices(db: Queryable, config: ServerConfig, userId: string, provision = false) {
  const spaceId = await wechatPersonalSpace(db, userId);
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
    const server = option.runtime_key === "opencode" && (await db.query(
      "SELECT 1 FROM hosts WHERE id=$1 AND kind='server'", [option.host_id],
    )).rowCount;
    const free = server ? await freeOpenCodeModelIds(models.map(item => item.value)) : [];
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
  target: NonNullable<Awaited<ReturnType<typeof wechatPersonalChoices>>>,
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

export async function queuePersonalWechatText(db: Queryable, config: ServerConfig, userId: string, text: string, selection: StoredWechatReplyModel) {
  const target = await wechatPersonalChoices(db, config, userId, true);
  const candidate = target && personalCandidates(target, normalizeWechatReplyModel(selection, target.choices));
  if (!target || !candidate) return null;
  const sessions = new PgSessionRepository(db);
  const session = await sessions.getWechatPersonalSession(target.spaceId, userId) ?? await sessions.createSession(target.spaceId, userId, {
    title: "微信个人对话", metadata: { wechat_personal: true },
  });
  return queueWechatPersonalTurn(db, config, {
    spaceId: target.spaceId, userId, sessionId: session.id, agentId: target.agentId, message: text,
    runtimeProfileId: candidate.choice.id,
    providerId: candidate.choice.providerId,
    model: candidate.model,
    sessionConfig: candidate.choice.modelOptionId
      ? [{ id: candidate.choice.modelOptionId, category: "model", type: "select", value: candidate.model }] : [],
    alternatives: candidate.alternatives,
  });
}
