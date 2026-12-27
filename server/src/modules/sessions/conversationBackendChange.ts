import type { ConversationBackendChange, ConversationBackendIdentity } from "@rainver/protocol";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { isProviderEligibleForUser, providerCredentialEligibilitySql, type ProviderEligibilityRow } from "../providers/eligibility.js";
import type { Queryable } from "../routeUtils/common.js";
import { latestConversationModelSource } from "./conversationModelSourceRead.js";
import { PgConversationExecutionContextRepository } from "./executionContextRepository.js";
import { chosenInstallation, effectiveAccountChoice } from "./accountChoice.js";
import { profileForConversationWorkspace, runtimeAvailability } from "./executionRuntimeAvailability.js";

type BackendMode = "runtime_native" | "model_provider";

interface StateRow extends ProviderEligibilityRow {
  runtime_profile_id: string;
  pinned_mode: BackendMode;
  pinned_provider_id: string | null;
  pinned_model: string | null;
  pinned_provider_name: string | null;
  pinned_provider_type: string | null;
  pinned_provider_enabled: boolean | null;
  pinned_provider_grant_enabled: boolean | null;
  pinned_provider_owner_user_id: string | null;
  pinned_provider_credential_type: string | null;
  pinned_provider_has_eligible_credential: boolean | null;
  current_mode: BackendMode;
  current_provider_id: string | null;
  current_model: string | null;
  current_provider_name: string | null;
}

interface ConversationBackendState {
  runtime_profile_id: string;
  pinned: ConversationBackendIdentity;
  current: ConversationBackendIdentity;
  changed: boolean;
  /** Whether the frozen backend's Provider may still be used by this person. True for a native one. */
  pinned_provider_usable: boolean;
  /** Whether the current backend's Provider may be used by this person. True for a native one. */
  provider_usable: boolean;
}

/** Who pays and which model answers. A native backend's model is the conversation's own choice, not part of it. */
export function sameBackend(left: ConversationBackendIdentity, right: ConversationBackendIdentity): boolean {
  return left.backend_mode === right.backend_mode
    && (left.backend_mode === "runtime_native"
      || (left.model_provider_id === right.model_provider_id && left.model_name === right.model_name));
}

/**
 * The backend an initialized conversation froze for this Agent, beside the one
 * the Agent's Profile names now. Null while nothing is frozen: a conversation
 * that has not started takes the Profile as it is.
 */
async function loadState(db: Queryable, input: { spaceId: string; userId: string; sessionId: string; agentId: string }) {
  const row = (await db.query<StateRow>(
    `SELECT binding.runtime_profile_id,
            binding.backend_mode_snapshot AS pinned_mode, binding.model_provider_id_snapshot AS pinned_provider_id,
            binding.model_name_snapshot AS pinned_model, pinned_provider.name AS pinned_provider_name,
            pinned_provider.provider_type AS pinned_provider_type,
            pinned_provider.enabled AS pinned_provider_enabled,
            pinned_grant.enabled AS pinned_provider_grant_enabled,
            pinned_provider.owner_user_id AS pinned_provider_owner_user_id,
            pinned_credential.credential_type AS pinned_provider_credential_type,
            ${providerCredentialEligibilitySql("pinned_provider.id", "pinned_provider.credential_id", "pinned_credential")} AS pinned_provider_has_eligible_credential,
            profile.backend_mode AS current_mode, profile.model_provider_id AS current_provider_id,
            profile.model_name AS current_model, provider.name AS current_provider_name,
            provider.provider_type, provider.enabled AS provider_enabled, provider_grant.enabled AS provider_grant_enabled,
            provider.owner_user_id AS provider_owner_user_id, credential.credential_type AS provider_credential_type,
            ${providerCredentialEligibilitySql("provider.id", "provider.credential_id", "credential")} AS provider_has_eligible_credential
       FROM session_conversation_backends binding
       JOIN conversation_execution_contexts context
         ON context.space_id = binding.space_id AND context.session_id = binding.session_id AND context.state = 'initialized'
       JOIN agent_runtime_profiles profile
         ON profile.id = binding.runtime_profile_id AND profile.space_id = binding.space_id AND profile.agent_id = binding.agent_id
       LEFT JOIN model_providers pinned_provider ON pinned_provider.id = binding.model_provider_id_snapshot
       LEFT JOIN model_provider_space_grants pinned_grant
         ON pinned_grant.provider_id = pinned_provider.id AND pinned_grant.space_id = binding.space_id
       LEFT JOIN credentials pinned_credential ON pinned_credential.id = pinned_provider.credential_id
       LEFT JOIN model_providers provider ON provider.id = profile.model_provider_id
       LEFT JOIN model_provider_space_grants provider_grant
         ON provider_grant.provider_id = provider.id AND provider_grant.space_id = profile.space_id
       LEFT JOIN credentials credential ON credential.id = provider.credential_id
      WHERE binding.space_id = $1 AND binding.session_id = $2 AND binding.agent_id = $3`,
    [input.spaceId, input.sessionId, input.agentId],
  )).rows[0];
  if (!row) return null;
  const pinned = { backend_mode: row.pinned_mode, model_provider_id: row.pinned_provider_id, model_name: row.pinned_model };
  const current = { backend_mode: row.current_mode, model_provider_id: row.current_provider_id, model_name: row.current_model };
  const pinnedProviderUsable = pinned.backend_mode === "runtime_native" || isProviderEligibleForUser({
    provider_type: row.pinned_provider_type,
    provider_enabled: row.pinned_provider_enabled,
    provider_grant_enabled: row.pinned_provider_grant_enabled,
    provider_owner_user_id: row.pinned_provider_owner_user_id,
    provider_credential_type: row.pinned_provider_credential_type,
    provider_has_eligible_credential: row.pinned_provider_has_eligible_credential,
  }, input.userId);
  return {
    row,
    runtime_profile_id: row.runtime_profile_id,
    pinned,
    current,
    changed: !sameBackend(pinned, current),
    pinned_provider_usable: pinnedProviderUsable,
    provider_usable: current.backend_mode === "runtime_native" || isProviderEligibleForUser(row, input.userId),
  };
}

export async function conversationBackendState(
  db: Queryable, input: { spaceId: string; userId: string; sessionId: string; agentId: string },
): Promise<ConversationBackendState | null> {
  return loadState(db, input);
}

/** Whether the frozen backend's Provider is still eligible for this person in this Space. */
export async function pinnedConversationProviderUsable(
  db: Queryable, input: { spaceId: string; userId: string; sessionId: string; agentId: string },
): Promise<boolean> {
  const state = await loadState(db, input);
  return state ? state.pinned_provider_usable : true;
}

/**
 * Evaluates whether `rebindConversationRuntime(..., { confirmed })` would admit
 * the Agent's current runtime right now, using the exact same Host, workspace,
 * CLI-copy and login-availability checks.
 */
async function switchTargetRuntimeUsable(
  db: Queryable,
  input: { spaceId: string; userId: string; sessionId: string; agentId: string; profileId: string },
): Promise<boolean> {
  const repository = new PgConversationExecutionContextRepository(db);
  const context = await repository.getContext(input.spaceId, input.sessionId);
  if (context?.state !== "initialized") return false;
  const profile = await repository.getRuntimeProfile(input.spaceId, input.agentId, input.profileId);
  const threads = new PgHostThreadRepository(db);
  const own = await threads.getForConversationAgent(input.spaceId, input.sessionId, input.agentId);
  const thread = own ?? await threads.getForDirect(input.agentId, input.userId);
  if (!profile?.enabled || !thread) return false;
  const { choice } = own ? await effectiveAccountChoice(db, { ...input, hostId: own.execution_host_id!, runtimeKey: own.runtime_key }) : { choice: null };
  const copyChanged = profile.runtime_key !== thread.runtime_key || chosenInstallation(profile, thread, choice) !== thread.runtime_installation;
  if (!own && copyChanged) return false;
  const pinnedProfile = profileForConversationWorkspace(profile, { ...thread, account_choice: choice }, context);
  if (!pinnedProfile) return false;
  const session = await repository.getVisibleSession({ spaceId: input.spaceId, userId: input.userId }, input.sessionId);
  if (!session || !await repository.canAgentParticipate(session, input.agentId, input.userId)) return false;
  const host = (await repository.listHosts(input.userId)).find((candidate) => candidate.id === context.execution_host_id) ?? null;
  const location = context.primary_workspace_location_id
    ? (await repository.listProjectLocations(input.spaceId, session.project_id)).find((candidate) => candidate.id === context.primary_workspace_location_id) ?? null
    : null;
  return runtimeAvailability(pinnedProfile, host, location, { allowStaleLocation: true }).usable;
}

/** What the conversation's settings offer to switch to. Null when the frozen backend is still the Agent's own. */
export async function conversationBackendChange(
  db: Queryable, input: { spaceId: string; userId: string; sessionId: string; agentId: string },
): Promise<ConversationBackendChange | null> {
  const state = await loadState(db, input);
  if (!state?.changed) return null;
  const { row, pinned, current } = state;
  // This conversation was moved to OpenCode's free models on purpose. The
  // profile still names the service, but that is not a pending backend adopt
  // while the service it left is still the profile's service.
  if (pinned.backend_mode === "runtime_native" && current.backend_mode === "model_provider") {
    const source = await latestConversationModelSource(db, input);
    if (source?.source === "native_free"
      && source.return_provider_id === current.model_provider_id
      && source.return_model_name === current.model_name) return null;
  }
  const runtimeUsable = state.provider_usable
    ? await switchTargetRuntimeUsable(db, { ...input, profileId: state.runtime_profile_id })
    : true;
  return {
    pinned: { ...pinned, provider_name: state.pinned_provider_usable ? row.pinned_provider_name : null },
    // A Provider this person may not use is not named to them.
    current: { ...current, provider_name: state.provider_usable ? row.current_provider_name : null },
    blocked: !state.provider_usable ? "provider_unavailable" : !runtimeUsable ? "runtime_unavailable" : null,
  };
}
