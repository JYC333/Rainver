import { randomUUID } from "node:crypto";
import { installationAccountId, type LaunchWorkspace } from "@rainver/protocol";
import { lockNoteAudienceRows } from "../agents/conversationNotes.js";
import { lockScopedNoteSession, scopedNoteRelease, scopedVendorRuns } from "../agents/scopedNoteContext.js";
import { hostInstallationIds } from "../hosts/capabilities.js";
import { PgHostThreadRepository, type HostThread } from "../hosts/threadRepository.js";
import { PgWorkspaceLocationRepository } from "../projectFolders/workspaceLocations.js";
import { sessionHoldsWorkDocs } from "../projectWorkDocs/handoffContext.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import type { RunGitSnapshot } from "../runs/contractSnapshot.js";
import { conversationCarriesIsolatingReads, pointerInSharedProfile, sensitiveThreadResumable, vendorSessionHeldIsolated } from "../runs/sensitiveRuntimeProfile.js";
import { readOnlyWorkspaceHostRefusal } from "../runs/workspaceAccessPolicy.js";
import { isLocalCliRuntimeAdapter } from "../runtimeAdapters/index.js";
import type { ResolvedConversationBackend } from "../sessions/conversationBackendRepository.js";
import { hostIsOnline } from "../sessions/executionContextRepository.js";
import type { ResolvedSessionConfig } from "../sessions/sessionConfig.js";
import { prepareAutomaticHandoff } from "./autoHandoff.js";
import { summaryToOpenFrom } from "./carriedContext.js";
import { HostDispatchRefusal } from "./hostDispatchErrors.js";
import { reusableModelHandoff } from "./sessionHandoff.js";

export interface PreparedRoomHostDispatch {
  project_folder_id: string | null;
  host_is_remote: boolean;
  host_thread: HostThread;
  workspace: LaunchWorkspace;
  host_prompt_fresh: boolean;
  host_resume_attempted: boolean;
  automatic_handoff: Awaited<ReturnType<typeof prepareAutomaticHandoff>>;
  dispatch_lock_id: string;
  git_snapshot: RunGitSnapshot;
}

export async function recordHostDispatch(
  threads: PgHostThreadRepository,
  thread: HostThread,
  input: { lastRunId: string; sessionId: string; dispatchLockId: string },
): Promise<void> {
  if (thread.container_kind === "conversation") {
    await threads.recordConversationDispatch(thread.id, input);
  } else {
    await threads.recordDirectDispatch(thread.id, input);
  }
}

export async function prepareHostConversationDispatch(input: {
  deferRoomResume?: boolean;
  delegationId?: string;
  continuationThreadId?: string;
  db: Queryable;
  backend: ResolvedConversationBackend;
  /**
   * `direct: true` marks a person's direct conversation in its own
   * Conversation container (thread, managed cwd, runtime profile and archive
   * keys are this Session's): one placed in a Project, so one Agent's chats in
   * two Projects never share host state, or (`sensitive: true`) a non-Project
   * one that may read sensitive data (ADR 0032). A privateChat also owns its
   * container without requiring a sensitive launch solely for Note access.
   * The Room-only Location rules
   * below (stale Location admission, isolated-workspace rebinding) stay
   * Room-only.
   */
  container: { kind: "conversation"; conversation_id: string; direct?: true; sensitive?: true; privateChat?: true; wechatPersonal?: true } | { kind: "direct"; user_id: string };
  sessionId: string;
  spaceId: string;
  projectId: string | null;
  agentId: string;
  userId: string;
  freshWeChatReply?: true;
  /** The message came from outside Rainver and is answered there. */
  externalInput?: true;
  modelHandoff?: { config: ResolvedSessionConfig; audience: readonly string[]; generate?: boolean;
    /** What a replacement session is sent for this turn beside the summary, in tokens; null when it cannot be bounded. */
    opening: () => Promise<number | null>;
  };
}): Promise<PreparedRoomHostDispatch | null> {
  const hostFields = [
    input.backend.execution_host_id,
    input.backend.workspace_mode,
    input.backend.runtime_installation,
  ];
  const hostBound = hostFields.every(Boolean);
  if (!hostBound) {
    if (hostFields.some(Boolean)) {
      throw new HostDispatchRefusal(409, `Room agent '${input.agentId}' has an incomplete host execution binding`);
    }
    return null;
  }
  if (!isLocalCliRuntimeAdapter(input.backend.runtime_key)) {
    throw new HostDispatchRefusal(409, `Room agent '${input.agentId}' has a host binding for an unsupported runtime`);
  }

  // A Project Room can contain several Conversations. Runtime continuity and
  // the managed cwd therefore belong to this Conversation, not to the Room.
  const conversationScoped = input.container.kind === "conversation";
  const direct = input.container.kind === "conversation" && input.container.direct ? input.container : null;
  const projectDirect = !!direct;
  const sensitiveDirect = direct?.sensitive === true;
  if (direct && (input.sessionId !== direct.conversation_id ||
    (!input.projectId && !sensitiveDirect && !direct.privateChat && !direct.wechatPersonal))) {
    throw new HostDispatchRefusal(422, "A Project direct conversation is its own Session's container");
  }
  const directUserId = input.container.kind === "direct" ? input.container.user_id : null;

  const target = input.backend.workspace_mode === "location"
    ? await new PgWorkspaceLocationRepository(input.db).resolveDispatchTarget(
        input.backend.workspace_location_id!,
        { allowStale: conversationScoped && !projectDirect },
      )
    : (await input.db.query<{
        host_id: string;
        host_kind: string;
        host_owner_user_id: string | null;
        host_status: string;
        last_heartbeat_at: string | null;
        capabilities_json: Record<string, unknown> | null;
      }>(
        `SELECT id AS host_id, kind AS host_kind, owner_user_id AS host_owner_user_id,
                status AS host_status, last_heartbeat_at, capabilities_json
           FROM hosts WHERE id = $1 LIMIT 1`,
        [input.backend.execution_host_id],
      )).rows[0];
  const hostKind = target && "execution_host_kind" in target
    ? target.execution_host_kind
    : target && "host_kind" in target
      ? target.host_kind
      : null;
  if (!target || target.host_id !== input.backend.execution_host_id || (hostKind !== "remote" && hostKind !== "server")) {
    throw new HostDispatchRefusal(409, `Room agent '${input.agentId}' has an invalid host execution target`);
  }
  if (!conversationScoped && !directUserId) {
    throw new HostDispatchRefusal(422, "Direct host dispatch requires a user-scoped container");
  }
  if (
    input.backend.workspace_mode === "location"
    && (!("project_id" in target) || target.project_id !== input.projectId)
  ) {
    throw new HostDispatchRefusal(409, `Location-bound Agent '${input.agentId}' requires its Project context`);
  }
  if (hostKind === "remote" && target.host_owner_user_id !== input.userId) {
    throw new HttpError(403, `Room agent '${input.agentId}' can only be triggered by its host owner`);
  }
  // Same predicate for both host kinds. `markOffline` only fires on a
  // WebSocket close, so a restart can leave `status = 'online'` against a
  // stale heartbeat. Do not skip the staleness term for the built-in host.
  const hostOnline = "host_online" in target
    ? target.host_online
    : hostIsOnline({ kind: hostKind, status: target.host_status, last_heartbeat_at: target.last_heartbeat_at });
  const executionReady = "execution_ready" in target ? target.execution_ready : true;
  // The built-in host runs the copies its daemon installed and has no vendor
  // CLI on PATH. Do not skip the installation check for it: a Room turn would
  // dispatch to a runtime that is not there and fail at the spawn.
  const runtimeAvailable = hostInstallationIds(target.capabilities_json, input.backend.runtime_key)
    .includes(input.backend.runtime_installation!);
  if (!hostOnline || !executionReady || !runtimeAvailable) {
    throw new HostDispatchRefusal(409, `Room agent '${input.agentId}' host is offline or its runtime is unavailable`);
  }

  // Ordinary Room sends reserve the thread here. The Worker checks its
  // previous context under the execution claim before composing the prompt.
  const deferResume = input.deferRoomResume && conversationScoped && !projectDirect
    && !input.delegationId && !input.continuationThreadId;
  const selection = input.modelHandoff?.config.selections.find(option => option.category === "model");
  const targetModel = selection?.value;
  const advertisedModel = input.backend.session_config_options?.some(option =>
    option.id === selection?.id && option.category === "model" && option.type === "select"
      && option.options.some(choice => choice.value === targetModel));
  const mayHandoff = input.modelHandoff && !input.backend.model_provider_id && input.backend.runtime_key === "claude_code"
    && advertisedModel && typeof targetModel === "string";
  // The last turn was a summary meant to open the next one: "compact now", or an idle summary whose cache has expired.
  const rested = input.modelHandoff && conversationScoped && !input.delegationId && !input.continuationThreadId && !input.externalInput
    ? await summaryToOpenFrom(input.db, { spaceId: input.spaceId, sessionId: input.sessionId, agentId: input.agentId },
      [input.userId, ...input.modelHandoff.audience]) : null;
  if (input.projectId && (!deferResume || mayHandoff || rested)) {
    await lockNoteAudienceRows(input.db, { space_id: input.spaceId, session_id: input.sessionId });
  }
  const threads = new PgHostThreadRepository(input.db);
  const directThread = () => input.backend.workspace_mode === "managed"
      ? threads.getOrCreateForDirect({
          workspaceMode: "managed",
          executionHostId: input.backend.execution_host_id!,
          userId: directUserId!,
          agentId: input.agentId,
          runtimeKey: input.backend.runtime_key,
          runtimeInstallation: input.backend.runtime_installation!,
          createdByUserId: input.userId,
        })
      : threads.getOrCreateForDirect({
          workspaceMode: "location",
          workspaceLocationId: input.backend.workspace_location_id!,
          executionHostId: input.backend.execution_host_id!,
          userId: directUserId!,
          agentId: input.agentId,
          runtimeKey: input.backend.runtime_key,
          runtimeInstallation: input.backend.runtime_installation!,
          createdByUserId: input.userId,
        });
  let hostThread = (input.continuationThreadId ? await threads.getById(input.continuationThreadId) : null)
    ?? (input.delegationId && conversationScoped && input.backend.workspace_mode === 'location'
    ? await threads.getOrCreateForDelegation({delegationId:input.delegationId,
        executionHostId:input.backend.execution_host_id!,workspaceLocationId:input.backend.workspace_location_id!,
        spaceId:input.spaceId,sessionId:input.sessionId,agentId:input.agentId,runtimeKey:input.backend.runtime_key,
        runtimeInstallation:input.backend.runtime_installation!,createdByUserId:input.userId})
    : conversationScoped
    ? await threads.getOrCreateForConversationAgent({
        executionHostId: input.backend.execution_host_id!,
        workspaceMode: input.backend.workspace_mode!,
        workspaceLocationId: input.backend.workspace_location_id,
        spaceId: input.spaceId,
        sessionId: input.sessionId,
        agentId: input.agentId,
        runtimeKey: input.backend.runtime_key,
        runtimeInstallation: input.backend.runtime_installation!,
        createdByUserId: input.userId,
      })
    : await directThread());
  if (!input.continuationThreadId && hostThread.container_kind === "direct" && hostThread.runtime_installation !== input.backend.runtime_installation
    && hostThread.runtime_key === input.backend.runtime_key && hostThread.execution_host_id === input.backend.execution_host_id
    && installationAccountId(hostThread.runtime_installation) !== installationAccountId(input.backend.runtime_installation)) {
    // The Agent was given another account of this CLI: these chats go on in a new vendor session of that account.
    if (!await threads.closeDirectForAccountChange(hostThread.id)) {
      throw new HostDispatchRefusal(409, "The Agent is still working with its previous CLI account; try again when it finishes");
    }
    hostThread = await directThread();
  }
  if (
    hostThread.execution_host_id !== input.backend.execution_host_id
    || hostThread.workspace_location_id !== input.backend.workspace_location_id
    || hostThread.workspace_mode !== input.backend.workspace_mode
    || hostThread.runtime_key !== input.backend.runtime_key
    || hostThread.runtime_installation !== input.backend.runtime_installation
  ) {
    throw new HostDispatchRefusal(
      409,
      `Room agent '${input.agentId}' has an existing host session pinned to a different runtime; remove and re-add it before changing the binding`,
    );
  }
  // Reset before rendering the prompt: a fresh private cwd needs the standing
  // context as well as a fresh vendor session.
  if(!input.freshWeChatReply && conversationScoped && !projectDirect && !input.delegationId && input.backend.workspace_mode==='location' && hostThread.vendor_session_id && (target.capabilities_json as {execution_workspaces?:{version:number}}|null)?.execution_workspaces?.version===2){
    const current=(await input.db.query<{id:string;generation:number}>(`SELECT id,generation FROM execution_workspaces WHERE session_id=$1 AND space_id=$2 AND workspace_location_id=$3 AND owner_kind='conversation' ORDER BY generation DESC LIMIT 1`,[input.sessionId,input.spaceId,input.backend.workspace_location_id])).rows[0];
    const binding=(await input.db.query<{execution_workspace_json:{id:string;generation:number}|null}>('SELECT execution_workspace_json FROM host_threads WHERE id=$1',[hostThread.id])).rows[0]?.execution_workspace_json;
    if(!current||current.id!==binding?.id||current.generation!==binding.generation)hostThread=await threads.resetConversationAgent(hostThread.id)??hostThread;
  }
  const dispatchLockId = randomUUID();
  const claimed = conversationScoped
    ? await threads.claimConversationDispatch(hostThread.id, dispatchLockId)
    : await threads.claimDirectDispatch(hostThread.id, dispatchLockId);
  if (!claimed) {
    const detail = `Room agent '${input.agentId}' is already handling another Room turn; wait for it to finish before sending another message`;
    throw new HostDispatchRefusal(409, detail, { detail, code: "room_agent_turn_in_progress" });
  }
  // The thread is re-read under the claim: a turn that settled between the read above and the claim
  // may have moved the pointer, and only the current one is judged and handed to the launch.
  const claimedThread = await threads.getById(hostThread.id);
  if (!claimedThread) throw new HostDispatchRefusal(409, "Conversation Agent thread disappeared during dispatch");
  hostThread = claimedThread;
  // A conversation that may read sensitive data resumes only a vendor session bound
  // to an isolated launch of this thread. The launch re-checks the exact profile.
  if (!input.freshWeChatReply && sensitiveDirect && hostThread.vendor_session_id
    && !await sensitiveThreadResumable(input.db, hostThread.id, { vendorSessionId: hostThread.vendor_session_id })) {
    hostThread = await threads.resetConversationAgent(hostThread.id, hostThread.vendor_session_id) ?? hostThread;
  } else if (!input.freshWeChatReply && !sensitiveDirect && hostThread.vendor_session_id
    && await vendorSessionHeldIsolated(input.db, hostThread.id, hostThread.vendor_session_id)
    // A turn that launches isolated or not at all (its conversation holds a plugin's sensitive read, ADR 0030) keeps the
    // session for its launch to judge (`sensitiveThreadResumable`); any other turn may launch with network.
    && !await conversationCarriesIsolatingReads(input.db, input.spaceId, input.sessionId)) {
    // A session an isolated launch held — a provider-bound Gmail automation's mail, say — is never resumed by a launch
    // with network (ADR 0036 §11): reset here, before the prompt is rendered, so this turn replays fresh.
    hostThread = await threads.retireVendorSession(hostThread.id, hostThread.vendor_session_id) ?? hostThread;
  } else if (!input.freshWeChatReply && hostThread.vendor_session_id && await pointerInSharedProfile(input.db, hostThread.id, hostThread.vendor_session_id)) {
    // A session in the ModelProvider directory both channels shared before they were kept apart (ADR 0036 §11): no launch
    // uses that directory now, so it replays fresh here rather than fail at launch on a session its CLI cannot find.
    hostThread = await threads.retireVendorSession(hostThread.id, hostThread.vendor_session_id) ?? hostThread;
  }
  let automaticHandoff: Awaited<ReturnType<typeof prepareAutomaticHandoff>> = null;
  let artifact: string | null = rested && hostThread.vendor_session_id === rested.vendor_session_id && hostThread.last_run_id === rested.run_id
    ? rested.artifact_id : null;
  if (!artifact && mayHandoff && input.modelHandoff && hostThread.vendor_session_id && hostThread.last_session_id === input.sessionId) {
    artifact = await reusableModelHandoff(input.db, {
      thread: hostThread, model: targetModel, userIds: [input.userId, ...input.modelHandoff.audience],
      opening: input.modelHandoff.opening,
    });
    if (!artifact && input.modelHandoff.generate && input.backend.workspace_mode === "managed"
      && !readOnlyWorkspaceHostRefusal("read", input.backend.runtime_key, hostKind, target.capabilities_json)) {
      automaticHandoff = await prepareAutomaticHandoff(input.db, hostThread, targetModel,
        [input.userId, ...input.modelHandoff.audience]);
    }
  }
  // A message from outside Rainver never continues a session that was given the Project's work documents.
  if (input.externalInput && hostThread.vendor_session_id && await sessionHoldsWorkDocs(input.db, input.spaceId, hostThread.id, hostThread.vendor_session_id)) {
    hostThread = await threads.retireVendorSession(hostThread.id, hostThread.vendor_session_id) ?? hostThread;
  }
  // Recheck the old grant before constructing a prompt that assumes the
  // vendor still has its context. The launch repeats this for its actual route.
  if ((!deferResume || artifact || automaticHandoff) && hostThread.vendor_session_id) {
    const vendor = hostThread.vendor_session_id;
    const held = await scopedVendorRuns(input.db,input.spaceId,hostThread.id,vendor);
    if (held.length) {
      const run = {id:held[0]!,space_id:input.spaceId,session_id:input.sessionId};
      // The dispatch can stage a prompt in this same Session after recheck.
      await lockScopedNoteSession(input.db,run);
      if (!await scopedNoteRelease(input.db,run,held)) {
        const fresh = await threads.retireVendorSession(hostThread.id,vendor);
        if (!fresh) throw new HostDispatchRefusal(409, "Conversation changed during dispatch");
        hostThread = fresh;
      }
    }
  }
  if (artifact && hostThread.vendor_session_id) {
    if (!await threads.stageHandoff(hostThread.id, artifact, hostThread.vendor_session_id, dispatchLockId)) {
      throw new HostDispatchRefusal(409, "Conversation changed during handoff");
    }
    hostThread = { ...hostThread, status: "session_reset", handoff_artifact_id: artifact };
  }
  // A thread with no vendor session is fresh whatever its status says: a
  // first turn after a rotation or reset that failed before the runtime
  // started one leaves `active` with nothing to resume, and must still replay.
  const hostPromptFresh = Boolean(input.freshWeChatReply) || hostThread.status === "session_reset"
    || hostThread.last_session_id !== input.sessionId
    || !hostThread.vendor_session_id;
  const gitSnapshot = await readRunGitSnapshot(
    input.db,
    input.spaceId,
    input.backend.workspace_mode === "location" ? input.backend.workspace_location_id : null,
    input.backend.workspace_mode === "managed",
  );
  return {
    project_folder_id: "project_folder_id" in target ? target.project_folder_id : null,
    host_is_remote: hostKind === "remote",
    workspace: input.backend.workspace_mode === "managed"
      ? { kind: "managed", agent_id: input.agentId, container: conversationScoped
          ? { kind: "conversation", conversation_id: input.sessionId }
          : { kind: "direct", user_id: directUserId! } }
      : { kind: "location", workspace_location_id: input.backend.workspace_location_id! },
    host_thread: { ...hostThread, dispatch_lock_id: dispatchLockId },
    host_prompt_fresh: hostPromptFresh,
    host_resume_attempted: Boolean(hostThread.vendor_session_id) && !hostPromptFresh,
    automatic_handoff: hostPromptFresh ? null : automaticHandoff,
    dispatch_lock_id: dispatchLockId,
    git_snapshot: gitSnapshot,
  };
}

export function unavailableGitSnapshot(): RunGitSnapshot {
  return {
    source: "unavailable",
    workspace_location_id: null,
    branch: null,
    commit_sha: null,
    dirty: null,
    execution_ready: false,
    observed_at: new Date().toISOString(),
  };
}

async function readRunGitSnapshot(
  db: Queryable,
  spaceId: string,
  workspaceLocationId: string | null,
  managed: boolean,
): Promise<RunGitSnapshot> {
  if (managed) {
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
  if (!workspaceLocationId) return unavailableGitSnapshot();
  const result = await db.query<{
    branch: string | null;
    git_head: string | null;
    dirty: boolean | null;
    execution_ready: boolean;
  }>(
    `SELECT branch, git_head, dirty, execution_ready
       FROM workspace_locations
      WHERE space_id = $1 AND id = $2
      LIMIT 1`,
    [spaceId, workspaceLocationId],
  );
  const location = result.rows[0];
  if (!location) return unavailableGitSnapshot();
  return {
    source: "workspace_location",
    workspace_location_id: workspaceLocationId,
    branch: location.branch,
    commit_sha: location.git_head,
    dirty: location.dirty,
    execution_ready: location.execution_ready,
    observed_at: new Date().toISOString(),
  };
}
