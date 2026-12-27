import { baseInstallation } from "@rainver/protocol";
import { hasQueuedRoomMessage, lockRoomConversationQueue } from "../rooms/messageQueueState.js";
import { ConversationExecutionContextError } from "./executionContextError.js";
export { ConversationExecutionContextError } from "./executionContextError.js";
import { prepareConversationParticipants } from "./conversationParticipantSelection.js";
import { conversationRuntimeDefaults } from "./conversationDefaults.js";
import { PgRoomRepository } from "../rooms/repository.js";
import { PgConversationBackendRepository } from "./conversationBackendRepository.js";
import { EXPLICIT_FREE_MODEL_UNAVAILABLE, explicitFreeOffer } from "./conversationModelSource.js";
import { reconcileSavedSessionConfig, retainsBoundServiceModel, savedModelRuntime } from "./sessionConfig.js";
import type {
  ConversationAttachmentMutation,
  ConversationAttachmentMutationResponse,
  ConversationExecutionHostSummary,
  ConversationExecutionInitializeRequest,
  ConversationExecutionPreflightRequest,
  ConversationExecutionPreflightResponse,
  ConversationExecutionRuntimeProfile,
  ConversationExecutionSummary,
  ConversationGitSnapshot,
  ConversationExecutionSelection,
  ConversationPrimarySelection,
  ConversationPinnedRuntime,
  ConversationRuntimeSelection,
  ConversationRuntimeChoice,
} from "@rainver/protocol";
import { installationName, reportedAccountLabel } from "../hosts/capabilities.js";
import { isUniqueViolation, withQueryableTransaction, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { assertProjectWriter, lockProjectAudience } from "../projects/access.js";
import { PgHostRepository } from "../hosts/repository.js";
import type { ServerConfig } from "../../config.js";
import { hostProviderProxyBaseUrl, PROVIDER_PROXY_UNREACHABLE } from "../runs/hostProviderProxyAddress.js";
import {locationIsOnline,profileForConversationWorkspace,runtimeAvailability,hostInstallationAvailability} from "./executionRuntimeAvailability.js";
export {locationIsOnline} from "./executionRuntimeAvailability.js";
import {rebindConversationRuntime} from "../hosts/conversationAccountBinding.js";
import { pinnedConversationProviderUsable, sameBackend } from "./conversationBackendChange.js";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/index.js";
import { PgWorkspaceLocationRepository } from "../projectFolders/workspaceLocations.js";
import { PgAgentRepository } from "../agents/repository.js";
import { PgConversationRuntimeSessionRepository } from "./conversationRuntimeSessionRepository.js";
import { PgSessionRepository } from "./repository.js";
import {
  attachmentSummary,
  hostIsOnline,
  hostSummary,
  PgConversationExecutionContextRepository,
  primarySummary,
  type ExecutionContextRow,
  type ExecutionHostRow,
  type ExecutionLocationRow,
  type ExecutionSessionRow,
  type RuntimeProfileRow,
} from "./executionContextRepository.js";

interface ConversationExecutionContextIdentity extends SpaceUserIdentity {}

/** The not-yet-stored draft a conversation has before its first initialize. */
function draftContext(session: { space_id: string; id: string }): ExecutionContextRow {
  const now = new Date().toISOString();
  return { id: "", space_id: session.space_id, session_id: session.id, execution_host_id: null, primary_workspace_mode: null,
    primary_project_folder_id: null, primary_workspace_location_id: null, state: "draft", initialized_at: null, initialized_by_user_id: null,
    dispatch_lock_id: null, queue_paused_at: null, workspace_baseline: null, git_branch: null, git_head: null, git_dirty: null,
    git_execution_ready: null, git_observed_at: null, created_at: now, updated_at: now };
}


type PreviewBinding = Awaited<ReturnType<PgConversationExecutionContextRepository["listBindings"]>>[number];
type PreviewRuntime = {
  thread: Awaited<ReturnType<PgConversationExecutionContextRepository["getConversationThread"]>>;
  profile: RuntimeProfileRow | null;
};

export class ConversationExecutionContextService {
  /** A Pool opens its own transactions; a client or core transaction port is joined. */
  constructor(private readonly pool: Queryable, private readonly config: ServerConfig | null = null) {}

  async preflight(
    identity: ConversationExecutionContextIdentity,
    sessionId: string,
    request: ConversationExecutionPreflightRequest = { selection: null, runtime: null },
  ): Promise<ConversationExecutionPreflightResponse> {
    return this.preview(identity, sessionId, request);
  }

  /**
   * What the person may choose for this conversation, given a proposed
   * selection. Reads only: a conversation without a stored context is a draft
   * (`initialize` creates its row under the conversation lock), and the
   * built-in Host row is ensured at boot.
   */
  async preview(
    identity: ConversationExecutionContextIdentity,
    sessionId: string,
    request: ConversationExecutionPreflightRequest = { selection: null, runtime: null },
  ): Promise<ConversationExecutionPreflightResponse> {
    const repository = new PgConversationExecutionContextRepository(this.pool as never);
    const session = await repository.getVisibleSession(identity, sessionId, { excludeWechatPersonal: true });
    if (!session) throw new ConversationExecutionContextError(404, "Conversation not found");
    const context = await repository.getContext(session.space_id, session.id) ?? draftContext(session);
    return this.buildPreflight(repository, identity, session, context, request);
  }

  async initialize(
    identity: ConversationExecutionContextIdentity,
    sessionId: string,
    request: ConversationExecutionInitializeRequest,
  ): Promise<ConversationExecutionSummary> {
    return withQueryableTransaction(this.pool, async (client) => {
      const admission = await new PgConversationExecutionContextRepository(client).getVisibleSession(identity,sessionId,{excludeWechatPersonal:true});
      if (!admission) throw new ConversationExecutionContextError(404,"Conversation not found");
      if (request.chair_agent_id) await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      if (admission.project_id) await lockProjectAudience(client,identity.spaceId,admission.project_id);
      if (admission.room_id && !await new PgRoomRepository(client).getVisibleRoom(identity.spaceId,identity.userId,admission.room_id,true)) throw new ConversationExecutionContextError(404,"Room not found");
      await new PgConversationRuntimeSessionRepository(client).lockConversation(
        identity.spaceId,
        sessionId,
      );
      const repository = new PgConversationExecutionContextRepository(client);
      const session = await repository.getVisibleSession(identity, sessionId, { forUpdate: true, excludeWechatPersonal: true });
      if (!session) throw new ConversationExecutionContextError(404, "Conversation not found");
      if (session.project_id) await assertProjectWriter(client, identity.spaceId, session.project_id, identity.userId);
      await new PgHostRepository(client).ensureServerHostId();
      const context = await repository.lockDraft(session);
      if (request.chair_agent_id) {
        const chair = request.chair_agent_id;
        if (!session.room_id || context.state !== "initialized" || request.participant_changes ||
            request.participant_agent_ids || request.additional_runtimes?.length || request.workspace_baseline) {
          throw new ConversationExecutionContextError(422, "Change only the chair of an initialized Room conversation");
        }
        const snapshot = await repository.participationSnapshot(session);
        if (request.participants_revision !== snapshot.participants_revision || context.dispatch_lock_id ||
            await hasQueuedRoomMessage(client, identity.spaceId, sessionId)) {
          throw new ConversationExecutionContextError(409, "Participants changed or work is pending. Refresh and retry.");
        }
        if (!snapshot.participant_agent_ids.includes(chair) || !await repository.canAgentParticipate(session, chair, identity.userId)) {
          throw new ConversationExecutionContextError(403, "Choose an authorized participant");
        }
        await client.query(
          `UPDATE sessions SET metadata_json=jsonb_set(COALESCE(metadata_json,'{}'::jsonb),'{chair_agent_id}',to_jsonb($3::text)),
            updated_at=clock_timestamp() WHERE space_id=$1 AND id=$2`, [identity.spaceId,sessionId,chair]);
        return this.buildSummary(repository, identity, session, context, request.runtime);
      }
      const requestedRuntimes = requestedRuntimeSelections(request);
      const participantSelection = await prepareConversationParticipants(client, identity, session, context, request, requestedRuntimes);
      request = participantSelection.request;
      const defaults = participantSelection.defaults;

      if (context.state === "initialized") {
        for(const runtime of requestedRuntimes)await rebindConversationRuntime(client,{spaceId:identity.spaceId,userId:identity.userId,sessionId:session.id,agentId:runtime.agent_id,requestedProfileId:runtime.runtime_profile_id});
        await this.assertImmutableSelection(repository, session, context, request.selection, request.runtime);
        if(request.workspace_baseline){
          if(session.project_id)await assertProjectWriter(client,identity.spaceId,session.project_id,identity.userId);
          if(context.dispatch_lock_id)throw new ConversationExecutionContextError(409,'Workspace baseline cannot change during dispatch');
          await repository.selectWorkspaceBaseline(identity.spaceId,sessionId,request.workspace_baseline);
          context.workspace_baseline=request.workspace_baseline;
        }
        const participantAgentIds = await repository.listConversationParticipantAgentIds(session);
        for (const runtime of requestedRuntimes) {
          if (!participantAgentIds.includes(runtime.agent_id) && !(request.participant_agent_ids?.includes(runtime.agent_id))) {
            throw new ConversationExecutionContextError(403, "The selected Agent is not a participant in this Conversation");
          }
        }
        // Profile identity and workspace stay pinned per Conversation × Agent;
        // an explicit CLI/copy edit to that Profile is reconciled above. Each
        // participating Agent may be explicitly initialized after the
        // Conversation itself has been initialized. This keeps multi-Agent
        // Room dispatch deterministic without guessing a CLI profile.
        const host = await this.requireHost(repository, identity.userId, context.execution_host_id!);
        this.assertHostUsable(host);
        const primary = {
          kind: context.primary_workspace_mode!,
          projectFolderId: context.primary_project_folder_id,
          locationId: context.primary_workspace_location_id,
        } as { kind: "managed" | "location"; projectFolderId: string | null; locationId: string | null };
        for (const runtime of requestedRuntimes) {
          const existingBinding = await repository.getBinding(identity.spaceId, session.id, runtime.agent_id);
          if (existingBinding) {
            const existingThread = await repository.getConversationThread(identity.spaceId, session.id, runtime.agent_id);
            if ((runtime.runtime_profile_id !== null && existingBinding.runtime_profile_id !== runtime.runtime_profile_id)
              || existingThread && (existingThread.runtime_key !== runtime.runtime_key
              || !namesConversationCopy(existingThread, runtime.runtime_installation))) {
              throw new ConversationExecutionContextError(409, "CLI runtime is fixed for this Conversation Agent; start a new Conversation to change it");
            }
            if(existingThread)continue;
          }
          const selectedProfile = await this.resolveRuntime(repository, client, session, host, primary, runtime, identity.userId);
          await repository.bindRuntime({
            spaceId: identity.spaceId,
            sessionId: session.id,
            userId: identity.userId,
            agentId: selectedProfile.agent_id,
            profileId: selectedProfile.id,
          });
          const thread = await new PgHostThreadRepository(client).getOrCreateForConversationAgent({
            executionHostId: host.id,
            workspaceMode: primary.kind,
            workspaceLocationId: primary.locationId,
            spaceId: identity.spaceId,
            sessionId: session.id,
            agentId: selectedProfile.agent_id,
            runtimeKey: selectedProfile.runtime_key,
            runtimeInstallation: selectedProfile.runtime_installation!,
            createdByUserId: identity.userId,
          });
          if (thread.execution_host_id !== host.id
            || thread.workspace_mode !== primary.kind
            || thread.workspace_location_id !== primary.locationId
            || thread.runtime_key !== selectedProfile.runtime_key
            || thread.runtime_installation !== selectedProfile.runtime_installation) {
            throw new ConversationExecutionContextError(409, "Conversation runtime continuity is already pinned to a different execution target");
          }
          const event = await new PgSessionRepository(client).addExecutionSystemEvent(
            identity.spaceId,
            identity.userId,
            session.id,
            {
              event: "execution_agent_runtime_initialized",
              eventKey: `execution_agent_runtime:${selectedProfile.agent_id}`,
              content: `Agent ${selectedProfile.agent_name} joined the Conversation runtime on ${host.name} with ${selectedProfile.runtime_key} (${installationName(host.capabilities_json, selectedProfile.runtime_key, selectedProfile.runtime_installation)}).`,
              details: {
                execution_host_id: host.id,
                primary_workspace_mode: primary.kind,
                primary_project_folder_id: primary.projectFolderId,
                primary_workspace_location_id: primary.locationId,
                agent_id: selectedProfile.agent_id,
                runtime_profile_id: selectedProfile.id,
                runtime_key: selectedProfile.runtime_key,
                runtime_installation: selectedProfile.runtime_installation,
              },
            },
          );
          if (!event) {
            throw new ConversationExecutionContextError(409, "Conversation access changed before the Agent runtime could be recorded; retry");
          }
        }
        return this.buildSummary(repository, identity, session, context, request.runtime);
      }

      const host = await this.requireHost(repository, identity.userId, request.selection.execution_host_id);
      this.assertHostUsable(host);
      const primary = await this.validatePrimary(repository, session, host, request.selection.primary);
      const initializedGit = primary.kind === "location"
        ? conversationGitSnapshot(await repository.getLocation(identity.spaceId, primary.projectFolderId!, primary.locationId!))
        : managedGitSnapshot();
      if (!initializedGit) {
        throw new ConversationExecutionContextError(409, "The selected Git workspace is unavailable; refresh and try again");
      }
      if (session.room_id && requestedRuntimes.some(runtime => runtime.runtime_profile_id === null)) {
        throw new ConversationExecutionContextError(409, "Configure the Agent runtime before starting a Room conversation");
      }
      const profile = await this.resolveRuntime(repository, client, session, host, primary, request.runtime, identity.userId);
      const participantAgentIds = request.participant_agent_ids ?? await repository.listConversationParticipantAgentIds(session);
      for (const runtime of requestedRuntimes) {
        if (!participantAgentIds.includes(runtime.agent_id)) {
          throw new ConversationExecutionContextError(403, "The selected Agent is not a participant in this Conversation");
        }
      }
      const participantProfiles: RuntimeProfileRow[] = [];
      for (const agentId of participantAgentIds) {
        const selected = requestedRuntimes.find((runtime) => runtime.agent_id === agentId);
        if (selected) {
          participantProfiles.push(agentId === profile.agent_id
            ? profile
            : await this.resolveRuntime(repository, client, session, host, primary, selected, identity.userId));
          continue;
        }
        // Chosen for a participant nobody selected, so the same gate the
        // explicit choice passes through (`resolveRuntime`) applies here:
        // preflight hides this Agent's profiles from a person who cannot
        // access it, and setup is blocked rather than pinned on their behalf.
        if (!await repository.canAgentParticipate(session, agentId, identity.userId)) {
          throw new ConversationExecutionContextError(403, "A participant Agent in this Conversation is not accessible to you");
        }
        const defaultProfileId = defaults.find(item=>item.agent_id===agentId)?.runtime_profile_id;
        const candidates = (await repository.listRuntimeProfiles(identity.spaceId, agentId, session.project_id, Boolean(session.room_id))).filter((candidate) =>
          candidate.execution_host_id === host.id
          && candidate.workspace_mode !== null
          && hostInstallationAvailability(host, candidate.runtime_key, candidate.runtime_installation, candidate.backend_mode).usable,
        );
        const preferred = candidates.find(candidate => candidate.id === defaultProfileId)
          ?? candidates.find(candidate => candidate.is_default);
        const candidate = preferred ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (!candidate) {
          throw new ConversationExecutionContextError(
            409,
            `Agent '${agentId}' needs an explicit usable CLI runtime on the selected Host before this Conversation can start`,
          );
        }
        participantProfiles.push(candidate);
      }
      const initialized = await repository.initialize({
        spaceId: identity.spaceId,
        sessionId: session.id,
        hostId: host.id,
        primaryMode: primary.kind,
        projectFolderId: primary.projectFolderId,
        locationId: primary.locationId,
        userId: identity.userId,
        workspaceBaseline:request.workspace_baseline??null,
        git: {
          branch: initializedGit.branch,
          commitSha: initializedGit.commit_sha,
          dirty: initializedGit.dirty,
          executionReady: initializedGit.execution_ready,
          observedAt: initializedGit.observed_at,
        },
      });
      const threads = new PgHostThreadRepository(client);
      for (const participant of participantProfiles) {
        const existingBinding = await repository.getBinding(identity.spaceId, session.id, participant.agent_id);
        if (existingBinding && (
          existingBinding.runtime_profile_id !== participant.id
        )) {
          throw new ConversationExecutionContextError(409, "The Conversation Agent runtime is already initialized with a different CLI");
        }
        await repository.bindRuntime({
          spaceId: identity.spaceId,
          sessionId: session.id,
          userId: identity.userId,
          agentId: participant.agent_id,
          profileId: participant.id,
        });
        const initialDefault = defaults.find(item=>item.agent_id===participant.agent_id && item.runtime_profile_id===participant.id);
        if (initialDefault) {
          const backends = new PgConversationBackendRepository(client, this.config);
          const option = (await backends.listOptions(identity.spaceId, identity.userId, participant.agent_id, session.project_id, {
            runtime_profile_id: participant.id,
            execution_host_id: host.id,
            workspace_mode: primary.kind,
            workspace_location_id: primary.locationId,
          })).find(option => option.runtime_profile_id === participant.id);
          const selections = reconcileSavedSessionConfig(
            initialDefault.session_config, option?.session_config_options ?? [],
            "participating" in initialDefault ? savedModelRuntime(participant) : undefined,
          ).selections;
          await backends.saveSessionConfig(identity.spaceId, session.id, participant.agent_id, selections);
          const cloneDefault = "clone_config" in initialDefault ? initialDefault.clone_config : null;
          if (cloneDefault) {
            const clone = reconcileSavedSessionConfig(cloneDefault, option?.session_config_options ?? [], savedModelRuntime(participant)).selections;
            // Without its model the setting says nothing: the clones follow the Agent.
            if (clone.some(item => item.category === "model")) await backends.saveCloneConfig(identity.spaceId, session.id, participant.agent_id, clone);
          }
        }
        const thread = await threads.getOrCreateForConversationAgent({
          executionHostId: host.id,
          workspaceMode: primary.kind,
          workspaceLocationId: primary.locationId,
          spaceId: identity.spaceId,
          sessionId: session.id,
          agentId: participant.agent_id,
          runtimeKey: participant.runtime_key,
          runtimeInstallation: participant.runtime_installation!,
          createdByUserId: identity.userId,
        });
        if (thread.execution_host_id !== host.id
          || thread.workspace_mode !== primary.kind
          || thread.workspace_location_id !== primary.locationId
          || thread.runtime_key !== participant.runtime_key
          || thread.runtime_installation !== participant.runtime_installation) {
          throw new ConversationExecutionContextError(409, "Conversation runtime continuity is already pinned to a different execution target");
        }
      }
      const event = await new PgSessionRepository(client).addExecutionSystemEvent(
        identity.spaceId,
        identity.userId,
        session.id,
        {
          event: "execution_context_initialized",
          eventKey: initialized.id,
          content: `Conversation initialized on ${host.name} with ${participantProfiles.length} Agent runtime${participantProfiles.length === 1 ? "" : "s"}.`,
          details: {
            execution_host_id: host.id,
            primary_workspace_mode: primary.kind,
            primary_project_folder_id: primary.projectFolderId,
            primary_workspace_location_id: primary.locationId,
            agent_id: profile.agent_id,
            runtime_profile_id: profile.id,
            runtime_key: profile.runtime_key,
            runtime_installation: profile.runtime_installation,
            agents: participantProfiles.map((participant) => ({
              agent_id: participant.agent_id,
              runtime_profile_id: participant.id,
              runtime_key: participant.runtime_key,
              runtime_installation: participant.runtime_installation,
            })),
          },
        },
      );
      if (!event) {
        throw new ConversationExecutionContextError(409, "Conversation access changed before initialization could be recorded; retry");
      }
      return this.buildSummary(repository, identity, session, initialized, request.runtime);
    });
  }

  async mutateAttachment(
    identity: ConversationExecutionContextIdentity,
    sessionId: string,
    mutation: ConversationAttachmentMutation,
  ): Promise<ConversationAttachmentMutationResponse> {
    return withQueryableTransaction(this.pool, async (client) => {
      // Attachment state is read into every subsequent Run under the same
      // Conversation advisory lock. Taking the lock before the row lock
      // prevents a grant/revoke from committing between dispatch admission
      // and the launch snapshot that dispatch persists.
      await new PgConversationRuntimeSessionRepository(client).lockConversation(
        identity.spaceId,
        sessionId,
      );
      const repository = new PgConversationExecutionContextRepository(client);
      const session = await repository.getVisibleSession(identity, sessionId, { forUpdate: true, excludeWechatPersonal: true });
      if (!session) throw new ConversationExecutionContextError(404, "Conversation not found");
      if (session.project_id) await assertProjectWriter(client, identity.spaceId, session.project_id, identity.userId);
      const context = await repository.lockDraft(session);
      if (context.state !== "initialized" || !context.execution_host_id) {
        throw new ConversationExecutionContextError(409, "Initialize the Conversation before changing Folder access");
      }
      const effectiveAfterRunId = await repository.latestRunId(identity.spaceId, session.id);
      const sessionRepository = new PgSessionRepository(client);
      const mutationEventKey = `execution_attachment:${mutation.mutation_id}`;
      const replay = await sessionRepository.findExecutionSystemEvent(
        identity.spaceId,
        identity.userId,
        session.id,
        mutationEventKey,
      );
      if (replay) {
        const existing = await repository.getAttachment(identity.spaceId, session.id, replay.attachment_id);
        if (!existing) {
          throw new ConversationExecutionContextError(409, "The previous Folder access change is no longer available; retry");
        }
        return {
          attachment: attachmentSummary(existing),
          effective_after_run_id: replay.effective_after_run_id,
        };
      }
      let attachment;
      let event: string;
      let eventKey: string;
      if (mutation.action === "attach") {
        const location = (await repository.listProjectLocations(identity.spaceId, session.project_id))
          .find((candidate) => candidate.project_folder_id === mutation.project_folder_id
            && candidate.id === mutation.workspace_location_id
            && candidate.status === "active");
        if (!location) {
          throw new ConversationExecutionContextError(404, "Project Folder Location not found");
        }
        if (!locationIsOnline(location) || location.execution_ready !== true) {
          throw new ConversationExecutionContextError(409, "The attached Workspace Location is not ready");
        }
        if (location.execution_host_id !== context.execution_host_id) {
          throw new ConversationExecutionContextError(409, "Attached Folders must use the Conversation's execution Host");
        }
        if (context.primary_workspace_location_id === location.id) {
          throw new ConversationExecutionContextError(409, "The Primary Workspace is already part of this Conversation");
        }
        const existing = (await repository.listAttachments(identity.spaceId, session.id))
          .find((row) => row.status === "active" && row.project_folder_id === mutation.project_folder_id);
        if (existing) throw new ConversationExecutionContextError(409, "This Folder is already attached to the Conversation");
        try {
          attachment = await repository.insertAttachment({
            spaceId: identity.spaceId,
            sessionId: session.id,
            projectFolderId: mutation.project_folder_id,
            locationId: mutation.workspace_location_id,
            accessMode: mutation.access_mode,
            userId: identity.userId,
          });
        } catch (error) {
          if (isUniqueViolation(error)) throw new ConversationExecutionContextError(409, "This Folder is already attached to the Conversation");
          throw error;
        }
        event = "execution_attachment_granted";
        eventKey = mutationEventKey;
      } else if (mutation.action === "set_access") {
        attachment = await repository.setAttachmentAccess(identity.spaceId, session.id, mutation.attachment_id, mutation.access_mode);
        if (!attachment) throw new ConversationExecutionContextError(404, "Active Conversation attachment not found");
        event = "execution_attachment_access_changed";
        eventKey = mutationEventKey;
      } else {
        attachment = await repository.revokeAttachment(identity.spaceId, session.id, mutation.attachment_id, identity.userId);
        if (!attachment) throw new ConversationExecutionContextError(404, "Active Conversation attachment not found");
        event = "execution_attachment_revoked";
        eventKey = mutationEventKey;
      }
      const eventMessage = await sessionRepository.addExecutionSystemEvent(
        identity.spaceId,
        identity.userId,
        session.id,
        {
          event,
          eventKey,
          content: event === "execution_attachment_revoked"
            ? "Conversation Folder access revoked for later Runs."
            : event === "execution_attachment_access_changed"
              ? `Conversation Folder access changed to ${attachment.access_mode} for later Runs.`
              : `Folder attached to the Conversation with ${attachment.access_mode} access for later Runs.`,
          details: {
            attachment_id: attachment.id,
            project_folder_id: attachment.project_folder_id,
            workspace_location_id: attachment.workspace_location_id,
            access_mode: attachment.access_mode,
            status: attachment.status,
            effective_after_run_id: effectiveAfterRunId,
            mutation_id: mutation.mutation_id,
          },
        },
      );
      if (!eventMessage) {
        throw new ConversationExecutionContextError(409, "Conversation access changed before the Folder access change could be recorded; retry");
      }
      return { attachment: attachmentSummary(attachment), effective_after_run_id: effectiveAfterRunId };
    });
  }

  private async buildPreflight(
    repository: PgConversationExecutionContextRepository,
    identity: ConversationExecutionContextIdentity,
    session: ExecutionSessionRow,
    context: ExecutionContextRow,
    request: ConversationExecutionPreflightRequest,
  ): Promise<ConversationExecutionPreflightResponse> {
    const hosts = await repository.listHosts(identity.userId);
    const locations = (await repository.listProjectLocations(identity.spaceId, session.project_id))
      .filter((location) => !location.host_owner_user_id || location.host_owner_user_id === identity.userId);
    const activeLocations = locations.filter((location) => location.status === "active");
    const participantAgents = await repository.listConversationParticipantAgents(session, true);
    const roomDefaults = session.room_id && context.state !== "initialized" ? (await new PgRoomRepository(this.pool).getVisibleRoom(identity.spaceId,identity.userId,session.room_id))?.conversation_defaults_json??[] : [];

    const participantAgentIds = participantAgents.map((agent) => agent.agent_id);
    // Room membership determines who participates, while the canonical Agent
    // access predicate determines whose runtime metadata this user may see.
    // Keep the roster intact so an inaccessible participant blocks setup, but
    // never expose that Agent's private runtime profiles in preflight.
    const visibleParticipantAgentIds: string[] = [];
    const workspaceIndependent = Boolean(session.room_id);
    for (const agentId of participantAgentIds) {
      if (await repository.canAgentParticipate(session, agentId, identity.userId)) {
        visibleParticipantAgentIds.push(agentId);
      }
    }
    const defaults = context.state === "initialized" ? [] : await conversationRuntimeDefaults(
      this.pool, session, visibleParticipantAgentIds, roomDefaults,
    );
    const rawRuntimeProfiles = (await Promise.all(
      visibleParticipantAgentIds.map((agentId) => repository.listRuntimeProfiles(identity.spaceId, agentId, session.project_id, workspaceIndependent)),
    )).flat();
    const initializedBindings = context.state === "initialized" ? await repository.listBindings(identity.spaceId, session.id) : [];
    const activeBindings = new Map(initializedBindings.map(binding => [binding.agent_id, binding]));
    const previewRuntimes = new Map<string, PreviewRuntime>();
    const retainedBindings = new Map<string,string>();
    const retainedThreads = new Set<string>();
    const pinnedProfiles = new Set<string>();
    if (context.state==='initialized') for (const agentId of visibleParticipantAgentIds) {
      // Available but inactive participants may still have a retained binding.
      const binding = activeBindings.get(agentId) ?? await repository.getBinding(identity.spaceId,session.id,agentId);
      if (binding) {
        retainedBindings.set(agentId,binding.runtime_profile_id);
        const thread = await repository.getConversationThread(identity.spaceId,session.id,agentId);
        if (!thread) {
          previewRuntimes.set(agentId, { thread, profile: null });
          continue;
        }
        retainedThreads.add(agentId);
        const index = rawRuntimeProfiles.findIndex(profile => profile.agent_id === agentId && profile.id === binding.runtime_profile_id);
        const original = rawRuntimeProfiles[index] ?? await repository.getRuntimeProfile(identity.spaceId,agentId,binding.runtime_profile_id);
        previewRuntimes.set(agentId, { thread, profile: original });
        const pinned = original && profileForConversationWorkspace(original,thread,context);
        if (pinned) pinnedProfiles.add(pinned.id);
        if (pinned && index >= 0) rawRuntimeProfiles[index] = pinned;
        else if (pinned) rawRuntimeProfiles.push(pinned);
      }
    }
    const defaultProfiles = new Map(defaults.map(item => [item.agent_id, item.runtime_profile_id]));
    const availableRuntimeProfiles: ConversationExecutionRuntimeProfile[] = rawRuntimeProfiles.map((profile) => {
      const host = profile.execution_host_id
        ? hosts.find((candidate) => candidate.id === profile.execution_host_id) ?? null
        : null;
      const location = profile.workspace_location_id
        ? locations.find((candidate) => candidate.id === profile.workspace_location_id) ?? null
        : null;
      const availability = runtimeAvailability(profile, host, location, {
        ignoreDefaultLocation: workspaceIndependent && !pinnedProfiles.has(profile.id),
        allowStaleLocation: context.state === "initialized"
          && context.primary_workspace_location_id === location?.id,
      });
      return {
        agent_id: profile.agent_id,
        agent_name: profile.agent_name,
        runtime_profile_id: profile.id,
        ...(profile.profile_name?.trim() ? { profile_name: profile.profile_name } : {}),
        runtime_key: profile.runtime_key,
        runtime_installation: profile.runtime_installation,
        ...reportedAccountLabel(host?.capabilities_json, profile.runtime_key, profile.runtime_installation),
        execution_host_id: profile.execution_host_id,
        workspace_mode: profile.workspace_mode,
        workspace_location_id: location?.id ?? null,
        retained_binding: retainedBindings.get(profile.agent_id)===profile.id,
        preferred: profile.is_default,
        usable: availability.usable,
        reason: availability.reason,
      } satisfies ConversationExecutionRuntimeProfile;
    });
    const defaultHosts = new Map(availableRuntimeProfiles.filter(profile =>
      profile.usable && defaultProfiles.get(profile.agent_id) === profile.runtime_profile_id,
    ).map(profile => [profile.agent_id, profile.execution_host_id]));
    for (const profile of availableRuntimeProfiles) {
      if (defaultHosts.has(profile.agent_id) && defaultHosts.get(profile.agent_id) === profile.execution_host_id) {
        profile.preferred = defaultProfiles.get(profile.agent_id) === profile.runtime_profile_id;
      }
    }
    // A disabled reusable profile must not hide a still-valid installation
    // reported by the Host; initialization may materialize a fresh enabled one.
    const existingTargets = new Set(rawRuntimeProfiles.filter((profile) => profile.enabled)
      .map(profile => runtimeTargetKey(profile, workspaceIndependent)));
    const hostTargets = await new PgWorkspaceLocationRepository(this.pool)
      .listHostExecutionTargets(identity.spaceId, session.project_id, identity.userId);
    for (const participant of session.room_id && context.state !== "initialized" ? [] : participantAgents) {
      if (!visibleParticipantAgentIds.includes(participant.agent_id)) continue;
      for (const target of hostTargets) {
        if (session.room_id && target.host_id !== context.execution_host_id) continue;
        const reportedHost = hosts.find((host) => host.id === target.host_id) ?? null;
        for (const runtime of target.runtimes) {
          for (const installation of runtime.installations) {
            const availability = reportedHost
              ? hostInstallationAvailability(reportedHost, runtime.runtime_key, installation.id)
              : { usable: false, reason: "The execution Host is unavailable" };
            const workspaceChoices = [
              ...(target.managed_workspace_available
                ? [{ mode: "managed" as const, locationId: null, ready: true }]
                : []),
              ...target.locations.map((location) => ({
                mode: "location" as const,
                locationId: location.id,
                ready: location.execution_ready,
              })),
            ];
            for (const workspace of workspaceChoices) {
              if (session.room_id && (workspace.mode !== context.primary_workspace_mode
                || workspace.locationId !== context.primary_workspace_location_id)) continue;
              const candidateKey = runtimeTargetKey({
                agent_id: participant.agent_id,
                execution_host_id: target.host_id,
                workspace_mode: workspace.mode,
                workspace_location_id: workspace.locationId,
                runtime_key: runtime.runtime_key,
                runtime_installation: installation.id,
              }, workspaceIndependent);
              if (existingTargets.has(candidateKey)) continue;
              const usable = target.host_online && workspace.ready && availability.usable;
              availableRuntimeProfiles.push({
                agent_id: participant.agent_id,
                agent_name: participant.agent_name,
                runtime_profile_id: null,
                runtime_key: runtime.runtime_key,
                runtime_installation: installation.id,
                ...(installation.native_account ? { account_label: installation.native_account.label } : {}),
                execution_host_id: target.host_id,
                workspace_mode: workspace.mode,
                workspace_location_id: workspace.locationId,
                preferred: false,
                usable,
                reason: !target.host_online
                  ? "The execution Host is offline"
                  : !workspace.ready
                    ? "The Workspace Location is not ready"
                    : availability.reason,
              });
            }
          }
        }
      }
    }
    const executableLocations = activeLocations.filter((location) => location.execution_ready && locationIsOnline(location));
    const preferredHostId = request.selection?.execution_host_id;
    const agentId = request.runtime?.agent_id ?? await repository.resolveConversationAgent(identity.spaceId, session.id, session.project_id);
    const usableRuntimeCandidates = availableRuntimeProfiles.filter((candidate) =>
      candidate.agent_id === agentId && candidate.usable
      && (!preferredHostId || candidate.execution_host_id === preferredHostId));
    const preferredRuntimeCandidates = usableRuntimeCandidates.filter((candidate) => candidate.preferred);
    const persistedRuntimeCandidates = usableRuntimeCandidates.filter((candidate) => candidate.runtime_profile_id !== null);
    const suggestedRuntimeCandidate = preferredRuntimeCandidates.length === 1
      ? preferredRuntimeCandidates[0]!
      : persistedRuntimeCandidates.length === 1
        ? persistedRuntimeCandidates[0]!
      : usableRuntimeCandidates.length === 1
        ? usableRuntimeCandidates[0]!
        : null;
    const runtime = context.state === "initialized"
      ? await this.runtimeForInitialized(repository, identity, session, context)
      : request.runtime ?? (suggestedRuntimeCandidate ? runtimeChoice(suggestedRuntimeCandidate) : null);
    const runtimes = context.state === "initialized"
      ? await this.runtimesForInitialized(repository, identity, session, context, initializedBindings, previewRuntimes)
      : [];
    const initializedRuntimeAvailability = context.state === "initialized"
      ? await Promise.all(initializedBindings.map(async (binding) => {
          const agentName = participantAgents.find((agent) => agent.agent_id === binding.agent_id)?.agent_name
            ?? "Unknown Agent";
          if (!visibleParticipantAgentIds.includes(binding.agent_id)) {
            return { agentName, usable: false, reason: "The pinned Agent is no longer accessible in this Conversation" };
          }
          // Candidate profiles answer a different question: what may be
          // selected for a new Conversation right now. Continuity for an
          // initialized Conversation is persisted separately and must be
          // restored from its binding + Host thread. In particular, a server
          // or daemon restart must not turn a temporary catalog miss into a
          // claim that the pinned runtime disappeared.
          const { profile, thread } = previewRuntimes.get(binding.agent_id) ?? {};
          if (!profile || !thread) {
            return { agentName, usable: false, reason: "The persisted runtime binding or Host thread is missing" };
          }
          const pinned = profileForConversationWorkspace(profile,thread,context);
          if (!pinned) {
            return { agentName, usable: false, reason: "The runtime profile no longer matches the pinned Host, CLI, or Primary Workspace" };
          }
          const pinnedHost = hosts.find((host) => host.id === thread.execution_host_id) ?? null;
          const pinnedLocation = thread.workspace_location_id
            ? locations.find((location) => location.id === thread.workspace_location_id) ?? null
            : null;
          const switched = pinned.runtime_key !== thread.runtime_key;
          if (switched && !sameBackend(binding, pinned)) {
            return { agentName, usable: false, reason: "The Agent now uses another CLI with a different model backend; switch its backend in this Conversation's model settings or start a new Conversation" };
          }
          if (binding.backend_mode === "model_provider" && !await pinnedConversationProviderUsable(repository.db, {
            spaceId: identity.spaceId, userId: identity.userId, sessionId: session.id, agentId: binding.agent_id,
          })) {
            return { agentName, usable: false, reason: "The pinned Conversation model Provider is unavailable in this Space" };
          }
          if (binding.backend_mode === "model_provider" && this.config && pinnedHost
            && !hostProviderProxyBaseUrl(pinnedHost, this.config)) {
            return { agentName, usable: false, reason: PROVIDER_PROXY_UNREACHABLE };
          }
          const availability = runtimeAvailability(switched ? pinned : { ...pinned, backend_mode: binding.backend_mode }, pinnedHost, pinnedLocation, {
            allowStaleLocation: context.primary_workspace_location_id === pinnedLocation?.id,
          });
          return { agentName, usable: availability.usable, reason: availability.reason };
        }))
      : [];
    const requestedPrimary = context.state === "initialized" ? primarySelection(context) : request.selection?.primary ?? null;
    const suggestedLocation = executableLocations.find(location => location.id === suggestedRuntimeCandidate?.workspace_location_id
      && (!preferredHostId || location.execution_host_id === preferredHostId));
    const suggestedPrimary = suggestedLocation
      ? { kind: "location" as const, workspace_location_id: suggestedLocation.id }
      : suggestedRuntimeCandidate?.workspace_mode === "managed"
        ? { kind: "managed" as const }
        : null;
    const compatibleLocations = executableLocations.filter(location => !preferredHostId || location.execution_host_id === preferredHostId);
    const defaultPrimary = requestedPrimary ?? suggestedPrimary ?? (compatibleLocations.length === 1
      ? { kind: "location" as const, workspace_location_id: compatibleLocations[0]!.id }
      : compatibleLocations.length === 0
        ? { kind: "managed" as const }
        : null);
    const selectedHostId = context.state === "initialized"
      ? context.execution_host_id
      : preferredHostId
        ?? (suggestedRuntimeCandidate ? suggestedRuntimeCandidate.execution_host_id
          : executableLocations.length === 1 ? executableLocations[0]!.execution_host_id
            : hosts.filter((candidate) => hostIsOnline(candidate)).length === 1 ? hosts.find((candidate) => hostIsOnline(candidate))?.id ?? null
              : null);
    const host = hosts.find((candidate) => candidate.id === selectedHostId) ?? null;
    const primaryLocation = defaultPrimary?.kind === "location"
      ? locations.find((location) => location.id === defaultPrimary.workspace_location_id) ?? null
      : null;
    const primary = context.state === "initialized"
      ? primarySummary(context, primaryLocation, session.id)
      : defaultPrimary === null
        ? null
        : primaryLocation
        ? { kind: "location" as const, project_folder_id: primaryLocation.project_folder_id, workspace_location_id: primaryLocation.id, display_path: primaryLocation.display_path }
        : { kind: "managed" as const, managed_workspace_id: session.id, display_path: null };
    const git = defaultPrimary?.kind === "location"
      ? conversationGitSnapshot(primaryLocation)
      : defaultPrimary?.kind === "managed"
        ? managedGitSnapshot()
        : null;
    const summary = {...await repository.participationSnapshot(session), ...this.summaryFromParts(context, session.id, host ? hostSummary(host, session.id) : null, pinnedRuntimeChoice(runtime), primary, git, await repository.listAttachments(identity.spaceId, session.id), runtimes)};
    const structuralBlock = primary?.kind==='location'&&summary.host?.isolated_workspaces_available===false?'execution_workspace_host_upgrade_required':context.state === "initialized"
      ? initializedBlockReason(summary, initializedRuntimeAvailability)
      : draftBlockReason(host, defaultPrimary, primaryLocation, runtime, hosts, usableRuntimeCandidates, workspaceIndependent);
    let blockedReason = structuralBlock ?? (context.state === "initialized" ? null : draftProxyReason(this.config, host, runtime, rawRuntimeProfiles));
    let dirtyAttachment=false;
    for(const a of summary.attachments)if(a.status==='active'&&a.git_dirty&&!await repository.hasOpenIsolatedWorkspace(identity.spaceId,session.id,a.workspace_location_id))dirtyAttachment=true;
    const needsBaseline=Boolean(!context.workspace_baseline&&((git?.dirty&&primary?.kind==='location'
      &&!(await repository.hasOpenIsolatedWorkspace(identity.spaceId,session.id,primary.workspace_location_id)))||dirtyAttachment));
    if (!blockedReason && !needsBaseline && summary.runtime) {
      const offer = await explicitFreeOffer(repository.db, { spaceId: identity.spaceId, sessionId: session.id, agentId: summary.runtime.agent_id });
      if (offer) {
        const saved = await new PgConversationBackendRepository(repository.db).sessionConfig(identity.spaceId, session.id, summary.runtime.agent_id);
        const model = saved.find((item) => item.category === "model" || item.id === "model")?.value;
        if (typeof model !== "string" || !offer.models.includes(model)) blockedReason = EXPLICIT_FREE_MODEL_UNAVAILABLE;
      }
    }
    return {
      summary: {
        ...summary,
        can_send: blockedReason === null&&!needsBaseline,
        blocked_reason: blockedReason??(needsBaseline?"waiting_for_baseline":null),
      },
      available_hosts: hosts.map((candidate) => hostSummary(candidate, session.id)),
      available_runtime_profiles: availableRuntimeProfiles,
      available_participant_agents: visibleParticipantAgentIds.map(agent_id => ({agent_id, retained_thread:retainedThreads.has(agent_id)})),
      available_primary_locations: activeLocations.map((location) => ({
        workspace_location_id: location.id,
        project_folder_id: location.project_folder_id,
        folder_name: location.folder_name,
        execution_host_id: location.execution_host_id,
        display_path: location.display_path,
        execution_ready: location.execution_ready,
        git: conversationGitSnapshot(location) ?? undefined,
      })),
    };
  }

  private async buildSummary(
    repository: PgConversationExecutionContextRepository,
    identity: ConversationExecutionContextIdentity,
    session: ExecutionSessionRow,
    context: ExecutionContextRow,
    requestedRuntime?: ConversationRuntimeChoice | null,
  ): Promise<ConversationExecutionSummary> {
    const hosts = await repository.listHosts(identity.userId);
    const host = context.execution_host_id ? hosts.find((candidate) => candidate.id === context.execution_host_id) ?? null : null;
    const location = context.primary_workspace_location_id && context.primary_project_folder_id
      ? await repository.getLocation(identity.spaceId, context.primary_project_folder_id, context.primary_workspace_location_id)
      : null;
    const runtime = context.state === "initialized"
      ? await this.runtimeForInitialized(repository, identity, session, context, requestedRuntime)
      : requestedRuntime ?? null;
    const runtimes = context.state === "initialized"
      ? await this.runtimesForInitialized(repository, identity, session, context, await repository.listBindings(identity.spaceId, session.id))
      : [];
    const primary = primarySummary(context, location, session.id);
    const git = primary?.kind === "location"
      ? conversationGitSnapshot(location)
      : primary?.kind === "managed"
        ? managedGitSnapshot()
        : null;
    return {...await repository.participationSnapshot(session), ...this.summaryFromParts(context, session.id, host ? hostSummary(host, session.id) : null, pinnedRuntimeChoice(runtime), primary, git, await repository.listAttachments(identity.spaceId, session.id), runtimes)};
  }

  private summaryFromParts(
    context: ExecutionContextRow,
    sessionId: string,
    host: ConversationExecutionHostSummary | null,
    runtime: ConversationRuntimeSelection | null,
    primary: ConversationExecutionSummary["primary"],
    git: ConversationGitSnapshot | null,
    attachments: ReturnType<typeof attachmentSummary>[],
    runtimes: ConversationPinnedRuntime[] = runtime ? [runtime] : [],
  ): ConversationExecutionSummary {
    return {
      session_id: sessionId,
      state: context.state,
      host,
      runtime,
      runtimes,
      primary,
      git,
      workspace_baseline:context.workspace_baseline??null,
      attachments,
      dispatch_locked: Boolean(context.dispatch_lock_id),
      queue_paused_at: context.queue_paused_at,
      can_send: false,
      blocked_reason: null,
    };
  }

  private async runtimeForInitialized(
    repository: PgConversationExecutionContextRepository,
    identity: ConversationExecutionContextIdentity,
    session: ExecutionSessionRow,
    context: ExecutionContextRow,
    requested?: ConversationRuntimeChoice | null,
  ): Promise<ConversationRuntimeSelection | null> {
    const agentId = await repository.resolveConversationAgent(identity.spaceId, session.id, session.project_id);
    if (!agentId || !(await repository.listConversationParticipantAgentIds(session)).includes(agentId)) return null;
    if (!await repository.canAgentParticipate(session, agentId, identity.userId)) return null;
    const binding = await repository.getBinding(identity.spaceId, session.id, agentId);
    const thread = await repository.getConversationThread(identity.spaceId, session.id, agentId);
    if (!binding || !thread) return null;
    const profile=await repository.getRuntimeProfile(identity.spaceId,agentId,binding.runtime_profile_id);
    const target=(profile&&profileForConversationWorkspace(profile,thread,context))||thread;
    return {
      agent_id: agentId,
      runtime_profile_id: binding.runtime_profile_id,
      runtime_key: target.runtime_key,
      runtime_installation: target.runtime_installation!,
    };
  }

  private async runtimesForInitialized(
    repository: PgConversationExecutionContextRepository,
    identity: ConversationExecutionContextIdentity,
    session: ExecutionSessionRow,
    context: ExecutionContextRow,
    bindings: PreviewBinding[],
    preview?: ReadonlyMap<string, PreviewRuntime>,
  ): Promise<ConversationPinnedRuntime[]> {
    const runtimes: ConversationPinnedRuntime[] = [];
    // Saved models are retained for launch-time validation. Only local Host
    // options are needed to reconcile modes, never the live provider catalog.
    const backends = new PgConversationBackendRepository(repository.db);
    for (const binding of bindings) {
      const cached = preview?.get(binding.agent_id);
      if (!cached && !await repository.canAgentParticipate(session, binding.agent_id, identity.userId)) continue;
      const thread = cached ? cached.thread : await repository.getConversationThread(identity.spaceId, session.id, binding.agent_id);
      if (!thread) continue;
      const profile = cached ? cached.profile : await repository.getRuntimeProfile(identity.spaceId,binding.agent_id,binding.runtime_profile_id);
      const candidate=(profile&&context&&profileForConversationWorkspace(profile,thread,context))||thread;
      const blockedCliSwitch=Boolean(profile&&candidate.runtime_key!==thread.runtime_key&&!sameBackend(binding,profile));
      const target=blockedCliSwitch?thread:candidate;
      const changed=target.runtime_key!==thread.runtime_key||target.runtime_installation!==thread.runtime_installation;
      // Another CLI with the same backend takes the Profile's backend with it; otherwise the frozen one answers.
      const backend = target.runtime_key === thread.runtime_key ? binding : { backend_mode: profile?.backend_mode };
      const saved = await backends.sessionConfig(identity.spaceId, session.id, binding.agent_id);
      const options = saved.length ? (await backends.listOptions(identity.spaceId, identity.userId, binding.agent_id, session.project_id, {
        ...target, ...backend, runtime_profile_id: binding.runtime_profile_id,
      }, binding.runtime_profile_id, session.id, "local"))[0]?.session_config_options ?? [] : [];
      const source = { runtime_key: target.runtime_key, backend_mode: backend.backend_mode,
        model_provider_id: "model_provider_id" in backend ? backend.model_provider_id : null };
      const effectiveConfig = reconcileSavedSessionConfig(saved, options, savedModelRuntime(source), retainsBoundServiceModel(source));
      runtimes.push({
        session_config: effectiveConfig.selections,
        session_config_dropped: effectiveConfig.dropped.length>0,
        agent_id: binding.agent_id,
        runtime_profile_id: binding.runtime_profile_id,
        runtime_key: target.runtime_key,
        runtime_installation: target.runtime_installation!,
        context_tokens: changed?null:thread.context_tokens,
        context_window_tokens: changed?null:thread.context_window_tokens,
        handoff_artifact_id: changed?null:thread.handoff_artifact_id,
        summary_artifact_id: changed?null:thread.summary_artifact_id,
        last_run_ended_at: changed||thread.status !== 'active' || thread.last_run_ended_at === null ? null : new Date(thread.last_run_ended_at).toISOString(),
        prompt_cache_ttl_seconds: getRuntimeAdapterSpec(target.runtime_key)?.usage.prompt_cache_ttl_seconds ?? null,
      });
    }
    return runtimes;
  }

  private async assertImmutableSelection(
    repository: PgConversationExecutionContextRepository,
    session: ExecutionSessionRow,
    context: ExecutionContextRow,
    selection: ConversationExecutionSelection,
    runtime: ConversationRuntimeChoice,
  ): Promise<void> {
    if (context.execution_host_id !== selection.execution_host_id
      || context.primary_workspace_mode !== selection.primary.kind
      || (selection.primary.kind === "location"
        && (context.primary_workspace_location_id !== selection.primary.workspace_location_id))) {
      throw new ConversationExecutionContextError(409, "Host and Primary Workspace are fixed for this Conversation; start a new Conversation to change them");
    }
    const binding = await repository.getBinding(session.space_id, session.id, runtime.agent_id);
    const thread = binding
      ? await repository.getConversationThread(session.space_id, session.id, runtime.agent_id)
      : null;
    if (binding && ((runtime.runtime_profile_id !== null && binding.runtime_profile_id !== runtime.runtime_profile_id)
      || thread?.runtime_key !== runtime.runtime_key
      || !thread || !namesConversationCopy(thread, runtime.runtime_installation))) {
      throw new ConversationExecutionContextError(409, "CLI runtime is fixed for this Conversation Agent; start a new Conversation to change it");
    }
  }

  private async requireHost(repository: PgConversationExecutionContextRepository, userId: string, hostId: string): Promise<ExecutionHostRow> {
    const host = (await repository.listHosts(userId)).find((candidate) => candidate.id === hostId);
    if (!host) throw new ConversationExecutionContextError(404, "Execution Host not found");
    return host;
  }

  private assertHostUsable(host: ExecutionHostRow): void {
    if (!hostIsOnline(host)) throw new ConversationExecutionContextError(503, "Execution Host is offline; reconnect it before initializing");
    if (host.owner_user_id) return;
  }

  private async validatePrimary(
    repository: PgConversationExecutionContextRepository,
    session: ExecutionSessionRow,
    host: ExecutionHostRow,
    primary: ConversationPrimarySelection,
  ): Promise<{ kind: "managed" | "location"; projectFolderId: string | null; locationId: string | null }> {
    if (primary.kind === "managed") return { kind: "managed", projectFolderId: null, locationId: null };
    const location = (await repository.listProjectLocations(session.space_id, session.project_id))
      .find((candidate) => candidate.id === primary.workspace_location_id && candidate.status === "active");
    if (!location || location.execution_host_id !== host.id || location.execution_ready !== true || !locationIsOnline(location)) {
      throw new ConversationExecutionContextError(409, "Primary Workspace Location is unavailable or belongs to another Host");
    }
    if (!session.project_id || location.project_folder_id === null) throw new ConversationExecutionContextError(422, "A Location Primary requires a Project Folder");
    return { kind: "location", projectFolderId: location.project_folder_id, locationId: location.id };
  }

  private async resolveRuntime(
    repository: PgConversationExecutionContextRepository,
    db: Queryable,
    session: ExecutionSessionRow,
    host: ExecutionHostRow,
    primary: { kind: "managed" | "location"; projectFolderId: string | null; locationId: string | null },
    runtime: ConversationRuntimeChoice,
    userId: string,
  ): Promise<RuntimeProfileRow> {
    if (!await repository.canAgentParticipate(session, runtime.agent_id, userId)) {
      throw new ConversationExecutionContextError(403, "The selected Agent is not a participant in this Conversation");
    }
    let runtimeProfileId = runtime.runtime_profile_id;
    if (runtimeProfileId === null) {
      // Every CLI runs on a host daemon, the built-in one included. A reusable
      // runtime profile is what any of them needs. The server host is not an
      // exception. Do not refuse it.
      if (host.kind !== "remote" && host.kind !== "server") {
        throw new ConversationExecutionContextError(422, "The selected CLI requires an execution host");
      }
      const ensured = await new PgAgentRepository(this.pool).ensureHostRuntimeProfileInTransaction(db, {
        spaceId: session.space_id,
        projectId: session.project_id,
        agentId: runtime.agent_id,
        actorUserId: userId,
        executionHostId: host.id,
        workspaceLocationId: primary.locationId,
        workspaceMode: primary.kind,
        runtimeKey: runtime.runtime_key,
        runtimeInstallation: runtime.runtime_installation,
      });
      runtimeProfileId = ensured.id;
    }
    const profile = await repository.getRuntimeProfile(session.space_id, runtime.agent_id, runtimeProfileId);
    if (!profile || !profile.enabled || profile.execution_host_id !== host.id || profile.runtime_key !== runtime.runtime_key || profile.runtime_installation !== runtime.runtime_installation) {
      throw new ConversationExecutionContextError(409, "Selected CLI runtime is not available on the selected Host");
    }
    if (!profile.workspace_mode || (profile.workspace_mode === "location" && !profile.workspace_location_id)) {
      throw new ConversationExecutionContextError(409, "Selected runtime is not a host-bound conversation runtime");
    }
    const installation = hostInstallationAvailability(host, profile.runtime_key, profile.runtime_installation, profile.backend_mode);
    if (!installation.usable) throw new ConversationExecutionContextError(409, installation.reason!);
    if (!session.room_id && (profile.workspace_mode !== primary.kind
      || (primary.kind === "location" && profile.workspace_location_id !== primary.locationId))) {
      throw new ConversationExecutionContextError(409, "Selected CLI runtime and Primary Workspace do not describe the same execution directory");
    }
    return profile;
  }
}

function conversationGitSnapshot(
  location: ExecutionLocationRow | null,
): ConversationGitSnapshot | null {
  if (!location) return null;
  return {
    source: "workspace_location",
    workspace_location_id: location.id,
    branch: location.branch,
    commit_sha: location.git_head,
    dirty: location.dirty,
    execution_ready: location.execution_ready,
    observed_at: new Date().toISOString(),
  };
}

function managedGitSnapshot(): ConversationGitSnapshot {
  return {
    source: "managed_workspace",
    workspace_location_id: null,
    branch: null,
    commit_sha: null,
    dirty: null,
    execution_ready: true,
    observed_at: new Date().toISOString(),
  };
}

function runtimeChoice(candidate: ConversationExecutionRuntimeProfile): ConversationRuntimeChoice {
  if (!candidate.runtime_installation) {
    throw new ConversationExecutionContextError(409, "The selected CLI installation is unavailable");
  }
  return {
    agent_id: candidate.agent_id,
    runtime_profile_id: candidate.runtime_profile_id,
    runtime_key: candidate.runtime_key,
    runtime_installation: candidate.runtime_installation,
  };
}

function pinnedRuntimeChoice(choice: ConversationRuntimeChoice | null): ConversationRuntimeSelection | null {
  return choice?.runtime_profile_id
    ? { ...choice, runtime_profile_id: choice.runtime_profile_id }
    : null;
}

function runtimeTargetKey(target: Pick<
  RuntimeProfileRow,
  "agent_id" | "execution_host_id" | "workspace_mode" | "workspace_location_id" | "runtime_key" | "runtime_installation"
>, workspaceIndependent: boolean): string {
  return [
    target.agent_id,
    target.execution_host_id ?? "",
    ...(workspaceIndependent ? [] : [target.workspace_mode ?? "", target.workspace_location_id ?? ""]),
    target.runtime_key,
    target.runtime_installation ?? "",
  ].join("\u0000");
}

function requestedRuntimeSelections(request: ConversationExecutionInitializeRequest): ConversationRuntimeChoice[] {
  const selections = [request.runtime, ...(request.additional_runtimes ?? [])];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.agent_id)) {
      throw new ConversationExecutionContextError(422, "Each Conversation Agent may have only one selected CLI runtime");
    }
    seen.add(selection.agent_id);
  }
  return selections;
}

function primarySelection(context: ExecutionContextRow): ConversationPrimarySelection | null {
  if (context.primary_workspace_mode === "managed") return { kind: "managed" };
  return context.primary_workspace_location_id ? { kind: "location", workspace_location_id: context.primary_workspace_location_id } : null;
}

function draftProxyReason(
  config: ServerConfig | null,
  host: ExecutionHostRow | null,
  runtime: ConversationRuntimeChoice | null,
  profiles: RuntimeProfileRow[],
): string | null {
  if (!config || !host || !runtime) return null;
  const selected = profiles.find((profile) =>
    profile.agent_id === runtime.agent_id
    && profile.execution_host_id === host.id
    && profile.runtime_key === runtime.runtime_key
    && profile.runtime_installation === runtime.runtime_installation
    && (runtime.runtime_profile_id === null || profile.id === runtime.runtime_profile_id));
  if (!selected || selected.backend_mode !== "model_provider") return null;
  return hostProviderProxyBaseUrl(host, config) ? null : PROVIDER_PROXY_UNREACHABLE;
}

function draftBlockReason(
  host: ExecutionHostRow | null,
  primary: ConversationPrimarySelection | null,
  primaryLocation: ExecutionLocationRow | null,
  runtime: ConversationRuntimeChoice | null,
  hosts: ExecutionHostRow[],
  usableRuntimes: ConversationExecutionRuntimeProfile[],
  workspaceIndependent: boolean,
): string | null {
  if (!host) return hosts.filter(hostIsOnline).length > 1 ? "Choose an execution Host" : "No usable execution Host is configured";
  if (!hostIsOnline(host)) return "Execution Host is offline; reconnect it before sending";
  if (!primary) return "Choose a Primary Folder or managed workspace";
  if (primary.kind === "location" && (!primaryLocation || primaryLocation.status !== "active"
    || !primaryLocation.execution_ready || !locationIsOnline(primaryLocation))) return "Choose a ready Primary Workspace Location";
  if (primaryLocation && primaryLocation.execution_host_id !== host.id) return "Primary Workspace and Host must be on the same execution Host";
  if (!runtime) return usableRuntimes.length > 1 ? "Choose a CLI installation" : "The selected Host reports no usable CLI installation";
  if (runtime.agent_id === "") return "Choose an Agent";
  const selectedRuntime = usableRuntimes.find((candidate) =>
    candidate.agent_id === runtime.agent_id
    && candidate.execution_host_id === host.id
    && candidate.runtime_key === runtime.runtime_key
    && candidate.runtime_installation === runtime.runtime_installation
    && (runtime.runtime_profile_id === null || candidate.runtime_profile_id === runtime.runtime_profile_id));
  if (!selectedRuntime || selectedRuntime.runtime_key !== runtime.runtime_key || selectedRuntime.runtime_installation !== runtime.runtime_installation) {
    return "The selected CLI installation is unavailable";
  }
  if (!workspaceIndependent && (selectedRuntime.workspace_mode !== primary.kind
    || (primary.kind === "location" && selectedRuntime.workspace_location_id !== primary.workspace_location_id))) {
    return "CLI installation and Primary Workspace must describe the same execution directory";
  }
  return null;
}

function initializedBlockReason(
  summary: ConversationExecutionSummary,
  boundRuntimes: Array<{ agentName: string; usable: boolean; reason: string | null }>,
): string | null {
  if (!summary.host) return "Execution Host is unavailable";
  if (!summary.host.online) return "Execution Host is offline; reconnect it before sending";
  if (!summary.runtime) return "The pinned CLI runtime is unavailable; start a new Conversation to change it";
  if (!summary.primary) return "The pinned Primary Workspace is unavailable";
  const unavailable = boundRuntimes.find((runtime) => !runtime.usable);
  if (unavailable) {
    if (unavailable.reason === PROVIDER_PROXY_UNREACHABLE) return PROVIDER_PROXY_UNREACHABLE;
    return `Pinned CLI runtime for Agent '${unavailable.agentName}' is unavailable${unavailable.reason ? `: ${unavailable.reason}` : ""}`;
  }
  return null;
}

/**
 * Whether a request names the copy this conversation runs. Where the
 * conversation chooses its own account, a client may still hold the account
 * the choice has since moved on from; the thread's account stands.
 */
function namesConversationCopy(thread: { runtime_installation: string; account_choice?: unknown }, installation: string): boolean {
  return thread.runtime_installation === installation
    || (Boolean(thread.account_choice) && baseInstallation(thread.runtime_installation) === baseInstallation(installation));
}
