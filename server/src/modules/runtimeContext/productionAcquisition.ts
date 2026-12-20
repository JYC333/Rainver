import { readTransferMessage } from '../rooms/transferMessage.js';
import { projectBriefContextText } from "../projects/briefConversationProjection.js";
import { usesIsolatedAgentContext } from "../agents/projectContextIsolation.js";
import { retrievalProjectsByItem, type RetrievalProjectRef } from "./retrievalProjects.js";
import type {
  ContextItem,
  MessageOut,
  RetrievalObjectType,
  SemanticCheckpoint,
} from "@rainver/protocol";
import * as protocol from "@rainver/protocol";
import { instructionInRunRequest, runRequestText } from "./runRequest.js";
import { projectSummaryPublication } from "../retrieval/releaseClosure.js";
import { createHash } from "node:crypto";
import { hostThreadDispatchInputs } from "../hosts/threadDispatchInputs.js";
import { selectedSkillInstruction } from "../skills/selectedSkills.js";
import { loadRoleSystemResources, roleSystemSkillInstruction } from "./roleSystemResources.js";
import {
  UNAVAILABLE_DATA_PACK_VERSION, dataPackDeliveryVersion, renderDataPack, renderHeldDataPack, renderUnavailableDataPack,
} from "../dataPacks/catalog.js";
import type { Pool } from "../../db/pool.js";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { retryTaskInstruction } from "../runs/retryPolicy.js";
import {
  PgRuntimeContextAcquisitionRepository,
  type RunContextRecord,
} from "./acquisitionRepository.js";
import { RetrievalSearchService, type RetrievalCandidateScope } from "../retrieval/index.js";
// Constructed at module load: the barrel may still be mid-evaluation in an import cycle.
import { RetrievalRegistry } from "../retrieval/registry.js";
import { knowledgeRetrievalAdapter } from "../knowledge/retrievalAdapter.js";
import { memoryRetrievalAdapter } from "../memory/retrievalAdapter.js";
import { projectRetrievalAdapter } from "../projects/retrievalAdapter.js";
import { sourceRetrievalAdapter } from "../sources/retrievalAdapter.js";
import { inquiryRetrievalAdapter } from "../inquiry/retrievalAdapter.js";
import { isContentVisibility } from "../access/contentAccessTypes.js";
import { contentReadSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import {
  loadSourcePolicySnapshots,
  sourceEgressPoliciesForSnapshots,
} from "../retrieval/sourcePolicy.js";
import {
  retrievalEgressAllowed,
  type RetrievalEgressDestination,
} from "../retrieval/egress/egressPolicy.js";
import { readSpaceRetrievalSettings } from "../retrieval/settings.js";
import { lineageRelease } from "../retrieval/lineageRelease.js";
import { sourcedObjectKey } from "../retrieval/objectSourceConnections.js";
import {
  ContentAccessAuditService,
  contentResourceTypeForRetrievalObject,
} from "../contentAccess/audit.js";
import { ContextWindowReconciliationRepository } from "./reconciliationRepository.js";
import { contextItemText, normalizeContextItem } from "./itemNormalizer.js";
import {
  RuntimeContextAcquisitionComposition,
  type RuntimeContextAcquisitionDiagnosticSink,
  type RuntimeContextAuthorityPort,
  type RuntimeContextAuthoritySnapshot,
  type RuntimeContextChannelProvider,
  type RuntimeContextRetrievalIntentPort,
} from "./acquisitionComposition.js";
import { RuntimeContextPlanningService, type RuntimeContextPlanningRequest } from "./planningService.js";
import { RetrievalCoordinator, type RetrievalContextAuthorizationPort } from "./retrievalCoordinator.js";
import { resolveExplicitReferences, roomScopedAgentReadSql, workContextRetrievalSwitchedOn } from "./workContextService.js";
import { PgSessionRepository } from "../sessions/repository.js";
import {
  buildChatConversationWindow,
  renderConversationWindow,
} from "../agents/messageContinuityWindow.js";
import {
  loadActiveSemanticCheckpoint,
  loadConversationContinuityThroughMessage,
  withholdPersonalRecent,
  loadRoomContinuityForRunRequest,
} from "./conversationContinuity.js";
import { assembleRoomConversationContext } from "../rooms/conversationContext.js";
import {
  PgRuntimeSkillProvider,
} from "../skills/runtimeSkillProvider.js";
import { isAcpRuntimeAdapter, isVendorCliAdapter } from "../runtimeAdapters/specs.js";
import { assertBriefingReferencesDeliverable, isBriefingReference, pendingBriefingReferences } from "../informationDigest/briefing/referenceDelivery.js";
import { routedRuntimeProviderDestination, runDestination } from "./runDestination.js";
import { acpSessionConfigFromRunOverride } from "../runs/cliConversationProtocol.js";
import { ACP_RUNTIME_MANAGED_WINDOW } from "../usage/modelCatalog.js";
import { effectiveRunProviderModel } from "../runs/remoteProviderBinding.js";
import { availableModels } from "../providers/dbReader.js";
import { loadConversationMessageContext } from "../sessions/conversationInputService.js";

type SetupRow = {
  id: string;
  version: number;
  scope_kind: string;
  project_id: string | null;
  agent_id: string | null;
  retrieval_preferences_json: unknown;
  pinned_refs_json: unknown;
  excluded_refs_json: unknown;
};

export const runtimeContextRetrievalRegistry = new RetrievalRegistry();
const registry = runtimeContextRetrievalRegistry;
for (const adapter of [
  knowledgeRetrievalAdapter,
  memoryRetrievalAdapter,
  projectRetrievalAdapter,
  sourceRetrievalAdapter,
  inquiryRetrievalAdapter,
]) registry.register(adapter);

class PgAuthorityProvider implements RuntimeContextAuthorityPort {
  private readonly context: PgRuntimeContextAcquisitionRepository;

  constructor(private readonly db: Pool) {
    this.context = new PgRuntimeContextAcquisitionRepository(db);
  }

  async resolve(request: RuntimeContextPlanningRequest): Promise<RuntimeContextAuthoritySnapshot> {
    const setup = await loadSetup(this.db, request);
    const run = await loadInvocationRun(this.db, this.context, request);
    if (!run || (run.owner_user_id !== request.identity.userId && run.instructed_by_user_id !== request.identity.userId)) {
      throw new Error("Runtime Context root task is not readable by the requesting user");
    }
    const control = await this.context.loadExecutionControlSnapshot(request.identity.spaceId, run.id);
    if (!control || control.work_context_setup_ref?.id !== setup.id
      || control.work_context_setup_ref.version !== String(setup.version)
      || control.agent_id !== setup.agent_id) {
      throw new Error("Execution control snapshot does not match the active Work Context authority");
    }
    if (!setup.agent_id) throw new Error("Agent task context requires an authoritative Agent id");
    const agent = await this.db.query(
      `SELECT 1 FROM agents agent
        WHERE agent.id=$1 AND agent.space_id=$2 AND agent.status='active'
          AND (
            ($4::varchar <> 'room_recipient' AND ${contentReadSql("agent", "agent", "$3")})
            OR (
              $4::varchar = 'room_recipient'
              AND ${roomScopedAgentReadSql("agent", "$3", "$5")}
            )
          )`,
      [setup.agent_id, request.identity.spaceId, request.identity.userId, setup.scope_kind, request.turn.work_context_scope_id],
    );
    if (!agent.rows[0]) throw new Error("Runtime Context Agent authority is no longer active or readable");
    const egressDestination = await revalidateExecutionDestination(this.db, control, run);
    const modelOverride = record(run.model_override_json);
    const profileSnapshot = record(run.runtime_profile_snapshot_json);
    // The AgentVersion does not carry a deployment model. A per-run model
    // override is honored only when present in the admitted Run; otherwise
    // the immutable Profile snapshot is authoritative. Native runtimes may
    // not expose their model before the ACP session starts.
    const selectedAcpModel = acpSessionConfigFromRunOverride(modelOverride)
      .filter((option) => option.category === "model" && option.type === "select")
      .at(-1)?.value;
    const model = profileSnapshot.backend_mode === "model_provider"
      ? stringValue(profileSnapshot.model_name)
      : typeof selectedAcpModel === "string" ? selectedAcpModel : stringValue(modelOverride.model);
    if (profileSnapshot.backend_mode === "model_provider" && !model) {
      throw new Error("Runtime Context planning requires the model selected by the Runtime Profile");
    }
    return {
      executionControlSnapshotId: control.id,
      setupRef: { type: "work_context_setup", id: setup.id, version: String(setup.version) },
      model,
      outputReserveTokens: control.output_contract.max_output_tokens,
      modelWindowOverride: profileSnapshot.backend_mode === "runtime_native" && isAcpRuntimeAdapter(run.runtime_key)
        ? ACP_RUNTIME_MANAGED_WINDOW
        : null,
      agentId: setup.agent_id,
      projectId: control.project_id,
      controlSnapshot: control,
      egressDestination,
    };
  }
}

class PgDirectProvider implements RuntimeContextChannelProvider {
  private readonly context: PgRuntimeContextAcquisitionRepository;
  constructor(private readonly db: Pool, private readonly config?: ServerConfig) {
    this.context = new PgRuntimeContextAcquisitionRepository(db);
  }

  async acquire(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    mode: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ): Promise<ContextItem[]> {
    const run = await loadInvocationRun(this.db, this.context, request);
    if (!run) throw new Error("Runtime Context root task disappeared during acquisition");
    const current = request.turn.current_message_ref.type === "run_request"
      && request.turn.current_message_ref.id === run.id
      ? { content: runRequestText(run), role: "run_request", created_at: "" }
      : await loadAuthorizedCurrentContextMessage(this.db, {
          messageId: request.turn.current_message_ref.id,
          spaceId: request.identity.spaceId,
          sessionId: run.session_id ?? "",
          userId: request.identity.userId,
          runId: run.id,
        });
    if (!current) throw new Error("Current input is missing or outside the Work Context scope");
    const messageContext = request.turn.current_message_ref.type === "message"
      ? await loadConversationMessageContext(this.db, {
          spaceId: request.identity.spaceId,
          messageId: request.turn.current_message_ref.id,
          content: current.content,
        })
      : null;
    const project = await this.context.loadPublishedProjectContext(
      request.identity.spaceId,
      authority.projectId,
      request.turn.work_context_scope_id,
      request.identity.userId,
      authority.setupRef,
      {
        brief: authority.controlSnapshot.project_brief_ref,
        instruction: authority.controlSnapshot.project_instruction_ref,
        instructionEnabled: authority.controlSnapshot.project_instruction_ref !== null,
      },
    );
    const items: ContextItem[] = [normalizeOwned({
      authority,
      request,
      // The row lookup above is the authority for the canonical source type;
      // never preserve a caller-supplied provenance label for a Message.
      sourceRef: { type: request.turn.current_message_ref.type, id: request.turn.current_message_ref.id },
      selection: "required",
      semanticRole: "user_input",
      trust: current.role === "system" ? "system_approved" : "user_confirmed",
      text: messageContext?.text ?? current.content,
      revalidation: {
        message_created_at: String(current.created_at ?? ""),
        input_resource_ids: messageContext?.inputResourceIds ?? [],
        // Delivered images and file snapshots: with input resources, what makes the message its sender's content.
        attachment_part_ids: messageContext?.attachmentPartIds ?? [],
        ...(request.turn.current_message_ref.type === "run_request"
          ? { run_instruction_in_request: instructionInRunRequest(run) }
          : {}),
      },
    })];
    if (request.turn.current_message_ref.type === "message" && isRoomConversation(run.model_override_json)) {
      if ("reference" in current && current.reference) {
        items.push(normalizeOwned({
          authority, request,
          sourceRef: { type: "room_quoted_history", id: request.turn.current_message_ref.id },
          selection: "required", semanticRole: "reference_data", trust: "external_untrusted",
          text: current.reference,
        }));
      }
      if (run.prompt?.trim()) {
        items.push(normalizeOwned({
          authority, request,
          sourceRef: { type: "room_recipient_instruction", id: run.id },
          selection: "required", semanticRole: "user_input", trust: "user_confirmed",
          text: run.prompt,
          conflictKey: "room_recipient_instruction",
        }));
      }
      const routing = roomRoutingInstruction(run.model_override_json);
      if (routing) {
        items.push(normalizeOwned({
          authority, request,
          sourceRef: { type: "room_routing_instruction", id: run.id },
          selection: "required", semanticRole: "reference_data", trust: "derived",
          text: routing,
          conflictKey: "room_routing_instruction",
        }));
      }
      items.push(...await this.briefingReferences(run, request, authority));
    }
    if (run.prompt?.trim() && run.instruction?.trim()
      && !(request.turn.current_message_ref.type === "run_request" && instructionInRunRequest(run))) {
      items.push(normalizeOwned({
        authority, request,
        sourceRef: { type: "run_instruction", id: run.id },
        identityKey: `run_instruction:${run.run_group_id ?? run.id}`,
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: run.instruction,
        conflictKey: "run_instruction",
      }));
    }
    const supervisorRetry = supervisorRetryContext(run.error_json);
    if (supervisorRetry) {
      items.push(normalizeOwned({
        authority, request,
        sourceRef: { type: "supervisor_retry", id: run.id },
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: supervisorRetry,
        conflictKey: "supervisor_retry",
      }));
    }
    // Canonical bounded method execution supplies its own approved instruction, not an Agent persona.
    if ((await import('../prompts/index.js')).isReadingMethodExecutor(run)) {
      if (diagnostics) {
        diagnostics.projectContext = {
          project_id: authority.projectId,
          standing_mode: "not_applicable",
          project_instruction: { status: "omitted", reason: "reading_method_executor", ref: null },
          project_brief: { status: "omitted", reason: "reading_method_executor", ref: null },
          agent_instruction: { status: "omitted", reason: "reading_method_executor", ref: null },
          room_identity: { status: "omitted", reason: "reading_method_executor" },
        };
      }
      return items;
    }
    // Standing items: what a vendor session holds for its whole life — the
    // Agent's instruction, the Project's Instruction and Brief, the Skills
    // bound to it, the Room identity block. Sent into a fresh session, and
    // into a resumed one only when their versions changed since that session
    // last received them (`host_threads.standing_digest`): the same discipline
    // as the Room identity block, and what every ACP client does with a
    // system prompt — set once, not re-sent with every follow-up.
    const standing: ContextItem[] = [];
    const roomIdentity = groupedAgentIdentityContext(run);
    if (roomIdentity) {
      standing.push(normalizeOwned({
        authority, request,
        sourceRef: { type: "run_group_agent_identity", id: run.id },
        identityKey: `run_group_agent_identity:${run.agent_id ?? run.id}`,
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: roomIdentity,
        conflictKey: "run_group_agent_identity",
      }));
    }
    // A retained Project's Agent instruction stays out of another Project's
    // execution, judged on the snapshot's Project exactly as the Delivery
    // gate re-checks it (`authorizeAgentVersionInstruction`).
    const isolatedAgent = run.system_prompt?.trim()
      ? await usesIsolatedAgentContext(
          this.db, request.identity.spaceId, authority.controlSnapshot.agent_id, authority.controlSnapshot.project_id,
        )
      : false;
    let agentInstructionRef: { type: string; id: string } | null = null;
    if (run.system_prompt?.trim() && !isolatedAgent) {
      if (!run.agent_version_id) throw new Error("Agent instruction has no authoritative version");
      agentInstructionRef = { type: "agent_version", id: run.agent_version_id };
      standing.push(normalizeOwned({
        authority, request,
        sourceRef: agentInstructionRef,
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: run.system_prompt,
      }));
    }
    // The execution snapshot is the authority on whether the Project
    // Instruction and Brief may reach this Run; a Work Context Setup only
    // pins which versions they are.
    let projectInstructionRef: { type: string; id: string; version?: string | null } | null = null;
    if (project.instruction && authority.controlSnapshot.project_instruction_ref) {
      projectInstructionRef = {
        type: "project_instruction_version",
        id: String(project.instruction.id),
        version: String(project.instruction.version),
      };
      standing.push(normalizeOwned({
        authority, request,
        sourceRef: projectInstructionRef,
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: String(project.instruction.instruction_text ?? ""),
        conflictKey: "project_instruction",
      }));
    }
    let projectBriefRef: { type: string; id: string; version?: string | null } | null = null;
    let projectBriefOmitReason = !authority.projectId
      ? "no_project"
      : !authority.controlSnapshot.project_brief_ref
        ? "not_configured"
        : "unavailable_or_withheld";
    if (project.brief && authority.controlSnapshot.project_brief_ref) {
      if ((await releasedBriefIds(this.db, request, authority, [String(project.brief.id)])).size) {
        projectBriefRef = {
          type: "project_brief_version",
          id: String(project.brief.id),
          version: String(project.brief.version),
        };
        standing.push(normalizeOwned({
          authority, request,
          sourceRef: projectBriefRef,
          selection: "required", semanticRole: "reference_data", trust: "domain_approved",
          // The model needs the Project's meaning, not its persistence/audit
          // envelope. Keep ids, version state, timestamps and reviewer identities
          // in server-owned provenance only; never serialize them into prompt text.
          text: projectBriefContextText(project.brief),
        }));
      } else {
        projectBriefOmitReason = "unavailable_or_withheld";
      }
    } else if (authority.projectId && authority.controlSnapshot.project_brief_ref
      && project.excludedReferences.some((ref) =>
        ref.type === "project_brief_version" && ref.id === authority.controlSnapshot.project_brief_ref?.id)) {
      projectBriefOmitReason = "excluded_by_setup";
    }
    // Role system resources: the Data Pack is standing reference data (sent
    // again when its version changes, otherwise referenced by version on every
    // turn); the Skill is per-turn like a selection, so the Host materializes
    // its files on every turn.
    const roleResources = await this.loadRoleSystemResourceItems(run, request, authority);
    standing.push(...roleResources.dataPacks);
    const researchMatrix = await this.loadProjectResearchMatrix(run, request, authority);
    if (researchMatrix) items.push(researchMatrix);
    if (mode === "execution") {
      const personalGrant = await this.context.loadPersonalGrantForRun(run);
      if (personalGrant) {
        items.push(normalizeContextItem({
          sourceRef: { type: "personal_memory_grant", id: personalGrant.metadata.grant_id },
          acquisition: "direct",
          selection: "required",
          semanticRole: "reference_data",
          trust: "user_confirmed",
          sensitivity: "highly_restricted",
          visibility: "private",
          ownerUserId: personalGrant.metadata.granting_user_id,
          spaceId: request.identity.spaceId,
          // PersonalMemoryGrant is a cross-Space exception for a local Run,
          // not an implicit external-disclosure approval.
          egressEligible: authority.controlSnapshot.egress.destination_type === "local_runtime"
            && sensitivityRank("highly_restricted")
              <= sensitivityRank(authority.controlSnapshot.egress.sensitivity_ceiling),
          text: personalGrant.summary,
          structuredPayload: { grant: personalGrant.metadata },
          revalidation: {
            status: "live",
            checked_at: new Date().toISOString(),
            execution_control_snapshot_id: authority.controlSnapshot.id,
          },
        }));
      }
    }
    const skillItems = await this.loadRuntimeSkillItems(run, request, authority);
    // Canonical message selections are delivered for this turn, including
    // continuations, under the live library bindings.
    // Preserve both authorization sources when an explicit selection also
    // supplies an autonomous Skill. The renderer sends the original once.
    const perTurnSkills = [...skillItems, ...roleResources.skills];
    const held = await this.standingAlreadyHeld(run, standing, mode);
    if (diagnostics) {
      const standingMode = standing.length === 0
        ? "not_applicable"
        : held
          ? "held_in_resumed_session"
          : "sent";
      const projectInstructionOmitReason = !authority.projectId
        ? "no_project"
        : !authority.controlSnapshot.project_instruction_ref
          ? "not_configured"
          : "disabled_or_unpublished";
      diagnostics.projectContext = {
        project_id: authority.projectId,
        standing_mode: standingMode,
        project_instruction: projectInstructionRef
          ? (held
              ? { status: "omitted", reason: "held_in_resumed_session", ref: projectInstructionRef }
              : { status: "included", reason: "included", ref: projectInstructionRef })
          : { status: "omitted", reason: projectInstructionOmitReason, ref: null },
        project_brief: projectBriefRef
          ? (held
              ? { status: "omitted", reason: "held_in_resumed_session", ref: projectBriefRef }
              : { status: "included", reason: "included", ref: projectBriefRef })
          : { status: "omitted", reason: projectBriefOmitReason, ref: null },
        agent_instruction: agentInstructionRef
          ? (held
              ? { status: "omitted", reason: "held_in_resumed_session", ref: agentInstructionRef }
              : { status: "included", reason: "included", ref: agentInstructionRef })
          : { status: "omitted", reason: isolatedAgent ? "isolated_cross_project_agent" : "not_configured", ref: null },
        room_identity: roomIdentity
          ? (held
              ? { status: "omitted", reason: "held_in_resumed_session" }
              : { status: "included", reason: "included" })
          : { status: "omitted", reason: "not_applicable" },
      };
    }
    // Every turn records the Data Pack version it relies on: the full pack when
    // standing items are sent, its version reference when the resumed session
    // already holds them, and a notice for a declared pack that is unavailable.
    return [...items, ...(held ? roleResources.heldDataPacks : standing), ...roleResources.unavailableDataPacks, ...perTurnSkills];
  }

  /**
   * Whether the vendor session this Run resumes already holds exactly these
   * standing items. Records the decision on the Run (digest + sent) so the
   * thread learns it when the Run lands (`hosts/threadOutcome.ts`); a preview
   * decides the same way but records nothing.
   */
  private async standingAlreadyHeld(
    run: RunContextRecord,
    standing: readonly ContextItem[],
    mode: "preview" | "execution",
  ): Promise<boolean> {
    const thread = hostThreadDispatchInputs({
      host_task_thread_id: run.host_task_thread_id ?? null,
      model_override_json: run.model_override_json,
    });
    if (!thread.thread_id) return false;
    const digest = standingItemsDigest(standing.map((item) => {
      const ref = item.source_ref;
      // The Run ref is required for delivery authorization, but changes on
      // every turn. Compare the Room identity's meaning, not its audit ref.
      return ref.type === "run_group_agent_identity"
        ? {
            type: ref.type,
            id: run.agent_id!,
            version: createHash("sha256").update(contextItemText(item)).digest("hex"),
          }
        : ref;
    }));
    const row = thread.resume_attempted
      ? (await this.db.query<{ standing_digest: string | null; vendor_session_id: string | null }>(
          // A direct thread has no space_id (ck_host_threads_owner); its
          // Space is its Agent's. Without this a resumed direct chat never
          // finds its digest and re-sends the standing items every turn.
          `SELECT standing_digest, vendor_session_id FROM host_threads
            WHERE id = $1
              AND (space_id = $2 OR (container_kind = 'direct' AND EXISTS (
                SELECT 1 FROM agents thread_agent
                 WHERE thread_agent.id = host_threads.agent_id AND thread_agent.space_id = $2
              )))`,
          [thread.thread_id, run.space_id],
        )).rows[0] ?? null
      : null;
    // Held only by the very session being resumed: a digest recorded for a
    // session the thread has since replaced says nothing about this one.
    const held = row !== null
      && row.vendor_session_id === thread.resume_session_id
      && row.standing_digest === digest;
    if (mode === "execution") {
      await this.context.recordHostThreadStandingDispatch(run.space_id, run.id, { digest, sent: !held });
    }
    return held;
  }

  /**
   * Briefing highlights attached for this turn of a vendor CLI session, gated
   * on the destination the Run's own binding fixes (`runDestination.ts`,
   * `referenceDelivery.ts`); the gateway re-checks it under its locks. A resumed
   * session reads them in the Room increment the recipient instruction already
   * carries; a fresh session, which is sent nothing of the transcript, gets
   * the copy the person attached as its own untrusted reference item.
   */
  private async briefingReferences(
    run: RunContextRecord,
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
  ): Promise<ContextItem[]> {
    if (!isVendorCliAdapter(run.runtime_key) || !run.session_id || !run.agent_id) return [];
    const pending = await pendingBriefingReferences(this.db, {
      spaceId: request.identity.spaceId,
      sessionId: run.session_id,
      currentMessageId: request.turn.current_message_ref.id,
      agentId: run.agent_id,
    });
    if (pending.length) {
      await assertBriefingReferencesDeliverable(this.db, request.identity.spaceId, pending, await runDestination(this.db, request.identity.spaceId, run));
    }
    if (briefingReferencesInRecipientInstruction(run.model_override_json)) return [];
    return pending.map((message) => normalizeOwned({
      authority, request,
      sourceRef: { type: "room_briefing_reference", id: message.id },
      selection: "required", semanticRole: "reference_data", trust: "external_untrusted",
      text: message.content,
    }));
  }

  private async loadProjectResearchMatrix(
    run: RunContextRecord,
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
  ): Promise<ContextItem | null> {
    const contract = record(run.contract_snapshot_json);
    const projectResearch = record(record(contract.workflow_input_json).project_research);
    const artifactId = stringValue(projectResearch.evidence_matrix_artifact_id);
    if (!artifactId || !authority.projectId) return null;
    // The matrix is rewritten in place by every later queue: the Run is given only the version its queue froze
    // (`synthesisCoordinator.queue`). A contract written before that version was frozen cannot say which it was given.
    const { evidenceMatrixVersionHeld, frozenEvidenceMatrix } = await import("../projectResearch/artifactService.js");
    const frozen = frozenEvidenceMatrix(contract);
    if (!frozen || frozen.artifactId !== artifactId) throw new Error("Project Research Evidence Matrix version was not frozen for this Run");
    const result = await this.db.query<{
      content: string | null;
      connections: unknown;
      visibility: "private" | "space_shared" | "selected_users";
      owner_user_id: string | null;
      updated_at: unknown;
    }>(
      `SELECT artifact.content,artifact.metadata_json->'source_connection_ids' AS connections,
              artifact.visibility,artifact.owner_user_id,artifact.updated_at
         FROM artifacts artifact
        WHERE artifact.id=$1 AND artifact.space_id=$2 AND artifact.project_id=$3
          AND artifact.artifact_type='evidence_matrix'
          AND ${contentReadSql("artifact", "artifact", "$4")}`,
      [artifactId, request.identity.spaceId, authority.projectId, request.identity.userId],
    );
    const row = result.rows[0];
    // The Artifact reader's own body release (research call and its
    // recursive input_refs, Source policy), not only the row ACL above.
    const { artifactBodyReleased } = await import("../artifacts/repository.js");
    const body = row ? await artifactBodyReleased(this.db, request.identity, artifactId) : null;
    if (!row || !body?.trim() || body !== row.content) throw new Error("Project Research Evidence Matrix is unavailable");
    if (!evidenceMatrixVersionHeld(frozen, row.content, row.connections)) {
      throw new Error("Project Research Evidence Matrix changed after its Run was queued");
    }
    return normalizeContextItem({
      sourceRef: { type: "project_research_evidence_matrix", id: artifactId },
      acquisition: "direct",
      selection: "required",
      semanticRole: "reference_data",
      trust: "domain_approved",
      sensitivity: "sensitive",
      visibility: row.visibility,
      ownerUserId: row.owner_user_id,
      spaceId: request.identity.spaceId,
      egressEligible: contextEgressEligible(authority, "sensitive"),
      text: row.content,
      structuredPayload: {
        project_id: authority.projectId,
        operation_id: stringValue(projectResearch.operation_id),
      },
      revalidation: {
        status: "live",
        checked_at: new Date().toISOString(),
        execution_control_snapshot_id: authority.controlSnapshot.id,
        source_updated_at: String(row.updated_at),
      },
    });
  }

  /**
   * The Skills and Data Packs the Agent's Role declared, under the controlled
   * reference rules of `roleSystemResources.ts`. Withheld, like the Agent's own
   * instruction, from an isolated cross-Project use.
   */
  private async loadRoleSystemResourceItems(
    run: RunContextRecord,
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
  ): Promise<{ skills: ContextItem[]; dataPacks: ContextItem[]; heldDataPacks: ContextItem[]; unavailableDataPacks: ContextItem[] }> {
    const none = { skills: [], dataPacks: [], heldDataPacks: [], unavailableDataPacks: [] };
    const agentId = authority.controlSnapshot.agent_id;
    if (!agentId || !run.agent_version_id) return none;
    if (await usesIsolatedAgentContext(this.db, request.identity.spaceId, agentId, authority.controlSnapshot.project_id)) {
      return none;
    }
    const resources = await loadRoleSystemResources(this.db, { spaceId: run.space_id, runId: run.id, agentId, config: this.config });
    if (resources.refused) {
      console.warn(`[runtime-context] Role system resources withheld: run=${run.id} ${resources.refused}`);
      return none;
    }
    if (resources.unavailable.length) {
      console.warn(`[runtime-context] Role system resources unavailable: run=${run.id} ${resources.unavailable.join(",")}`);
    }
    const skills = run.runtime_key ? resources.skills.map(skill => normalizeOwned({ authority, request,
      sourceRef: { type: "role_system_skill", id: skill.content.skill_package_id, version: `${skill.content.package_hash}:${run.id}` },
      selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
      text: roleSystemSkillInstruction(skill.content), structuredPayload: { skill_package: skill.content, builtin_key: skill.key },
    })) : [];
    const packItem = (id: string, version: string, delivery: "full" | "held" | "unavailable", text: string,
      pack?: { content_version: string; content_sha256: string }) => normalizeOwned({ authority, request,
      sourceRef: { type: "system_data_pack", id, version },
      selection: "required", semanticRole: "reference_data", trust: "domain_approved", sensitivity: "normal",
      text,
      structuredPayload: { data_pack: { id, delivery, ...(pack ? { content_version: pack.content_version, content_sha256: pack.content_sha256 } : {}) } },
      conflictKey: `system_data_pack:${id}`,
    });
    return {
      skills,
      dataPacks: resources.data_packs.map(pack => packItem(pack.id, dataPackDeliveryVersion(pack), "full", renderDataPack(pack), pack)),
      heldDataPacks: resources.data_packs.map(pack => packItem(pack.id, dataPackDeliveryVersion(pack), "held", renderHeldDataPack(pack), pack)),
      unavailableDataPacks: resources.unavailable_data_packs.map(id =>
        packItem(id, UNAVAILABLE_DATA_PACK_VERSION, "unavailable", renderUnavailableDataPack(id))),
    };
  }

  private async loadRuntimeSkillItems(
    run: RunContextRecord,
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
  ): Promise<ContextItem[]> {
    if (!run.runtime_key) return [];
    const candidates = await new PgRuntimeSkillProvider(this.db).loadCandidatesForRun({
      space_id: run.space_id, run_id: run.id, runtime_key: run.runtime_key,
      project_id: authority.controlSnapshot.project_id, agent_id: authority.controlSnapshot.agent_id,
      instructed_by_user_id: run.instructed_by_user_id, viewer_user_id: request.identity.userId,
      session_id: run.session_id,
      message_id: request.turn.current_message_ref.type === "message" ? request.turn.current_message_ref.id : null,
    });
    const items: ContextItem[] = [];
    for (const skill of candidates) {
      items.push(normalizeOwned({ authority, request,
        sourceRef: { type: "skill_package_binding", id: skill.binding_id, version: `${skill.content.package_hash}:${run.id}` },
        selection: "required", semanticRole: "delegated_instruction", trust: "system_approved",
        text: selectedSkillInstruction(skill.content), structuredPayload: { skill_package: skill.content },
      }));
    }
    return items;
  }
}

export async function loadAuthorizedCurrentContextMessage(
  db: Queryable,
  input: { messageId: string; spaceId: string; sessionId: string; userId: string; runId: string },
): Promise<{ reference?: string | null; content: string; role: string; created_at: unknown; linked_run_id: string | null } | undefined> {
  // A direct chat message is linked to the Run it started and to every
  // retry of that turn (`retry_run_ids`, appended by the retry route).
  const row = (await db.query<{ shared_from: string | null; content: string; role: string; created_at: unknown; linked_run_id: string | null }>(
    `SELECT message.metadata_json->>'shared_from' AS shared_from, message.content, message.role, message.created_at,
            CASE WHEN COALESCE(message.metadata_json->'retry_run_ids', '[]'::jsonb) ? $5::text
                 THEN $5::text ELSE message.run_id END AS linked_run_id
       FROM messages message
       JOIN sessions session ON session.id=message.session_id AND session.space_id=message.space_id
       LEFT JOIN room_user_members room_member
         ON room_member.room_id=session.room_id AND room_member.space_id=session.space_id
        AND room_member.user_id=$4 AND room_member.status='active'
        AND ${roomConversationAudienceSql("session.space_id", "session.id", "$4")}
      WHERE message.id=$1 AND message.space_id=$2
        AND message.session_id=$3
        AND (
          (message.role='user' AND message.user_id=$4
            AND session.room_id IS NULL AND session.user_id=$4
            AND (message.run_id=$5 OR COALESCE(message.metadata_json->'retry_run_ids', '[]'::jsonb) ? $5::text))
          OR (message.role='user' AND message.user_id=$4
            AND session.room_id IS NOT NULL AND room_member.user_id IS NOT NULL)
          OR (message.role='system'
            AND session.room_id IS NOT NULL AND room_member.user_id IS NOT NULL
            AND message.metadata_json->>'room_display'='internal'
            AND message.metadata_json->>'continuation'='true'
            AND message.metadata_json->>'continuation_requested_by_user_id'=$4)
        )
      FOR SHARE OF message`,
    [input.messageId, input.spaceId, input.sessionId, input.userId, input.runId],
  )).rows[0];
  if (!row) return undefined;
  const { shared_from, ...message } = row;
  return shared_from === "private_assistant_excerpt"
    ? { ...message, ...readTransferMessage(message.content) } : message;
}

export { projectBriefConversationProjection } from "../projects/briefConversationProjection.js";

class PgExplicitProvider implements RuntimeContextChannelProvider {
  constructor(private readonly db: Pool) {}

  async acquire(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    _mode?: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ): Promise<ContextItem[]> {
    const setupRefs = await this.db.query<{ pinned_refs_json: unknown; excluded_refs_json: unknown }>(
      `SELECT pinned_refs_json, excluded_refs_json FROM work_context_setups
        WHERE id=$1 AND space_id=$2 AND version=$3 AND user_id=$4`,
      [authority.setupRef.id, request.identity.spaceId, Number(authority.setupRef.version), request.identity.userId],
    );
    const excluded = refs(setupRefs.rows[0]?.excluded_refs_json);
    const excludedKeys = new Set(excluded.map(refKey));
    const directRefKeys = new Set([
      authority.controlSnapshot.project_brief_ref,
      authority.controlSnapshot.project_instruction_ref,
    ].flatMap((ref) => ref ? [`${ref.type}:${ref.id}`] : []));
    // The approved Brief and Instruction are already direct required inputs.
    // A Setup may also retain them in pinned_refs; acquiring them twice would
    // duplicate reference data or manufacture a mandatory instruction conflict.
    const rawPinned = refs(setupRefs.rows[0]?.pinned_refs_json);
    const pinned = rawPinned
      .filter((ref) => !directRefKeys.has(refKey(ref)) && !excludedKeys.has(refKey(ref)));
    const oneOff = request.turn.one_off_refs.filter((ref) => !excludedKeys.has(refKey(ref)));
    assertExplicitControls(authority, rawPinned, request.turn.one_off_refs);
    // References were checked when pinned or attached; one the person has
    // since lost is left out here and the rest of the context continues.
    const resolved = await resolveExplicitReferences(
      this.db,
      request.identity,
      [...pinned, ...oneOff],
      authority.projectId,
      { withheldBrief: "omit" },
    );
    const explicit = [...pinned, ...oneOff];
    const releasedBriefs = await releasedBriefIds(this.db, request, authority,
      explicit.filter((ref, index) => ref.type === "project_brief_version" && resolved[index]).map((ref) => ref.id));
    const items = resolved.flatMap((value, index) => {
      const ref = explicit[index]!;
      if (!value || (ref.type === "project_brief_version" && !releasedBriefs.has(ref.id))) return [];
      const instruction = ref.type === "project_instruction_version";
      // A Brief carries its one canonical text (`projectBriefContextText`), never its persistence envelope.
      const text = instruction ? String(value.instruction_text ?? "")
        : ref.type === "project_brief_version" ? projectBriefContextText(value) : JSON.stringify(value);
      return normalizeOwned({
        authority, request, sourceRef: ref,
        selection: "pinned",
        semanticRole: instruction ? "delegated_instruction" : "reference_data",
        trust: instruction ? "system_approved" : "user_confirmed",
        text,
        conflictKey: instruction ? "project_instruction" : null,
        acquisition: "explicit",
        sensitivity: "normal",
      });
    });
    if (diagnostics) {
      const excludedOrDuplicate = (rawPinned.length - pinned.length) + (request.turn.one_off_refs.length - oneOff.length);
      diagnostics.explicitReferences = {
        pinned_requested_count: rawPinned.length,
        one_off_requested_count: request.turn.one_off_refs.length,
        included_count: items.length,
        omitted_excluded_or_duplicate_count: excludedOrDuplicate,
        omitted_unavailable_count: Math.max(0, explicit.length - items.length),
      };
    }
    return items;
  }
}

/**
 * The Brief versions whose whole Source lineage may reach this Run: the
 * person, its Agent and its actual model destination (`lineageRelease`). A
 * Brief restates what it cites, so one that may not is left out of the plan,
 * and the Delivery gate rechecks the same rule (`authorizeExplicitSource`).
 */
async function releasedBriefIds(
  db: Queryable,
  request: RuntimeContextPlanningRequest,
  authority: RuntimeContextAuthoritySnapshot,
  briefIds: readonly string[],
): Promise<Set<string>> {
  if (!briefIds.length) return new Set();
  const refs = briefIds.map((id) => ({ resource_type: "project_brief_version", id }));
  const released = await lineageRelease(db, request.identity.spaceId, refs, {
    viewerUserId: request.identity.userId,
    agentId: authority.controlSnapshot.agent_id,
    destination: authority.egressDestination,
  });
  return new Set(refs.filter((ref) => released.get(sourcedObjectKey(ref)) === null).map((ref) => ref.id));
}

class PgCheckpointContinuityProvider implements RuntimeContextChannelProvider {
  private readonly context: PgRuntimeContextAcquisitionRepository;
  private readonly sessions: PgSessionRepository;

  constructor(private readonly db: Pool) {
    this.context = new PgRuntimeContextAcquisitionRepository(db);
    this.sessions = new PgSessionRepository(db);
  }

  async acquire(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    _mode?: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ): Promise<ContextItem[]> {
    const run = await loadInvocationRun(this.db, this.context, request);
    if (!run?.session_id) {
      if (diagnostics) diagnostics.continuity = { status: "skipped", reason: "no_session" };
      return [];
    }
    // An ACP Run's vendor session holds the conversation, and a fresh session
    // opens from the prompt the Room layer builds (`modules/hosts.md`); the
    // ledger and checkpoints are the record, never a replay into the prompt
    // (ADR 0014 §11). Continuity items are for bounded provider work only.
    if (isVendorCliAdapter(run.runtime_key)) {
      if (diagnostics) diagnostics.continuity = { status: "skipped", reason: "vendor_cli_session_managed" };
      return [];
    }
    // A session summary turn resumes the session that already holds the
    // conversation; a window read now would end in the person's pending turn.
    if (record(record(run.model_override_json).chat_turn).kind === "handoff") {
      if (diagnostics) diagnostics.continuity = { status: "skipped", reason: "handoff_turn" };
      return [];
    }
    const session = await this.sessions.getConversationForBackendSelection(
      request.identity.spaceId,
      request.identity.userId,
      run.session_id,
    );
    if (!session) throw new Error("Conversation continuity is outside the active user's scope");
    const bounded = request.turn.current_message_ref.type === "message"
      ? await loadConversationContinuityThroughMessage(this.db, {
          spaceId: request.identity.spaceId,
          sessionId: session.id,
          workContextScopeId: request.turn.work_context_scope_id,
          currentMessageId: request.turn.current_message_ref.id,
        })
      : await (async () => {
          const checkpoint = await loadActiveSemanticCheckpoint(
            this.db,
            request.identity.spaceId,
            request.turn.work_context_scope_id,
          );
          if (session.room_id) {
            const tail = await loadRoomContinuityForRunRequest(this.db,{spaceId:request.identity.spaceId,sessionId:session.id});
            return {...tail,checkpoint:tail.withheld ? null : checkpoint};
          }
          // The personal Assistant's replies drawn from account or search content stay out (`withholdPersonalRecent`).
          return withholdPersonalRecent(this.db, { spaceId: request.identity.spaceId, sessionId: session.id }, {
            messages: await this.sessions.listRecentMessagesForContext(
              request.identity.spaceId,
              request.identity.userId,
              session.id,
              80,
            ) ?? [],
            room_conversation: false,
            checkpoint,
          });
        })();
    const { messages, checkpoint } = bounded;
    const current = request.turn.current_message_ref.type === "message"
      ? messages.find((message) => message.id === request.turn.current_message_ref.id)
      : syntheticRunRequestMessage(run, request);
    if (!current) throw new Error("Current conversation message is unavailable for continuity planning");
    const continuity = renderCheckpointContinuity(messages, current, checkpoint, bounded.room_conversation);
    if (!continuity) {
      if (diagnostics) diagnostics.continuity = { status: "empty", reason: "no_prior_messages" };
      return [];
    }
    const replayed = new Set(continuity.messageRefs.map((ref) => ref.id));
    const references = messages.filter((message) => replayed.has(message.id) && isBriefingReference(message));
    if (references.length) {
      await assertBriefingReferencesDeliverable(this.db, request.identity.spaceId, references, await runDestination(this.db, request.identity.spaceId, run));
    }
    if (diagnostics) diagnostics.continuity = { status: "included", reason: "included" };
    return [normalizeOwned({
      authority,
      request,
      sourceRef: checkpoint
        ? { type: "semantic_checkpoint", id: checkpoint.id, version: String(checkpoint.version) }
        : { type: "session", id: session.id },
      selection: "ranked",
      semanticRole: "reference_data",
      trust: "derived",
      text: continuity.text,
      acquisition: "continuity",
      rank: 1,
      structuredPayload: {
        session_ref: { type: "session", id: session.id },
        checkpoint_ref: checkpoint
          ? { type: "semantic_checkpoint", id: checkpoint.id, version: String(checkpoint.version) }
          : null,
        message_refs: continuity.messageRefs,
        conversation_window_trace: continuity.trace,
      },
      revalidation: { session_status: session.status },
    })];
  }
}

export function renderCheckpointContinuity(
  messages: readonly MessageOut[],
  current: MessageOut,
  checkpoint: SemanticCheckpoint | null,
  roomConversation = false,
): { text: string; messageRefs: Array<{ type: "message"; id: string }>; trace: Record<string, unknown> } | null {
  if (roomConversation) {
    const roomContext = assembleRoomConversationContext({ messages, currentMessage: current });
    if (!roomContext) return null;
    return {
      text: ["[Recent Room turns]", ...roomContext.recent_messages.map((message) => `${message.role}:\n${message.content}`)].join("\n\n"),
      messageRefs: roomContext.message_refs.map((id) => ({ type: "message" as const, id })),
      trace: {
        ...roomContext.trace,
        semantic_checkpoint_ref: null,
        semantic_checkpoint_cursor: checkpoint?.covered_cursor ?? null,
      },
    };
  }
  const window = buildChatConversationWindow({ messages, currentMessage: current });
  const history = renderConversationWindow({
    ...window,
    messages: window.messages.filter((message) => !message.current),
  }).trim();
  const checkpointText = checkpoint ? renderSemanticCheckpoint(checkpoint) : "";
  const text = [checkpointText, history].filter(Boolean).join("\n\n");
  if (!text) return null;
  return {
    text,
    messageRefs: window.messages
      .filter((message) => !message.current && message.message_id)
      .map((message) => ({ type: "message" as const, id: message.message_id! })),
    trace: {
      ...window.trace,
      semantic_checkpoint_ref: checkpoint
        ? { type: "semantic_checkpoint", id: checkpoint.id, version: String(checkpoint.version) }
        : null,
      semantic_checkpoint_cursor: checkpoint?.covered_cursor ?? null,
    },
  };
}

function renderSemanticCheckpoint(checkpoint: SemanticCheckpoint): string {
  return `Validated continuity checkpoint (derived reference data):\n${JSON.stringify({
    goals: checkpoint.goals,
    user_intent: checkpoint.user_intent,
    decisions: checkpoint.decisions,
    constraints: checkpoint.constraints,
    facts: checkpoint.facts,
    open_questions: checkpoint.open_questions,
    tasks: checkpoint.tasks,
    artifact_refs: checkpoint.artifact_refs,
    tool_refs: checkpoint.tool_refs,
    correction_refs: checkpoint.correction_refs,
  })}`;
}

export class PgRetrievalIntentProvider implements RuntimeContextRetrievalIntentPort {
  constructor(private readonly db: Pool) {}

  async resolve(
    request: RuntimeContextPlanningRequest,
    authority: RuntimeContextAuthoritySnapshot,
    channelMode?: "preview" | "execution",
    diagnostics?: RuntimeContextAcquisitionDiagnosticSink,
  ) {
    const setup = await loadSetup(this.db, request);
    const preferences = record(setup.retrieval_preferences_json);
    const scope = authority.controlSnapshot.readable_scope;
    if (!workContextRetrievalSwitchedOn(setup.scope_kind, preferences)) {
      if (diagnostics) diagnostics.retrievalSkipReason = "retrieval_switch_off";
      return null;
    }
    if (!scope.retrieval_enabled) {
      if (diagnostics) diagnostics.retrievalSkipReason = "policy_disabled";
      return null;
    }
    const query = request.turn.retrieval_intent?.trim();
    if (!query) {
      if (diagnostics) diagnostics.retrievalSkipReason = "no_retrieval_intent";
      return null;
    }
    const preferredDomains = Array.isArray(preferences.preferred_domains)
      ? preferences.preferred_domains.filter((value): value is string => typeof value === "string")
      : undefined;
    const governedDomains = scope.unrestricted_source_categories.includes("retrieval")
      ? undefined
      : scope.allowed_source_types
          .filter((value) => value.startsWith("retrieval:"))
          .map((value) => value.slice("retrieval:".length));
    if (preferredDomains && governedDomains
      && preferredDomains.some((domain) => !governedDomains.includes(domain))) {
      throw new Error("Work Context retrieval domains exceed immutable execution controls");
    }
    const effectiveDomains = preferredDomains ?? governedDomains;
    const objectTypes = effectiveDomains ? objectTypesForDomains(effectiveDomains) : registry.objectTypes();
    const mode: "exact" | "hybrid" | "broad" = preferences.mode === "exact" || preferences.mode === "broad"
      ? preferences.mode
      : "hybrid";
    return {
      spaceId: request.identity.spaceId,
      userId: request.identity.userId,
      agentId: authority.agentId,
      runId: channelMode === "execution" ? (await loadInvocationRun(this.db, new PgRuntimeContextAcquisitionRepository(this.db), request))?.id ?? null : null,
      executionControlSnapshotId: authority.executionControlSnapshotId,
      ...(authority.controlSnapshot.project_id && await usesIsolatedAgentContext(this.db, request.identity.spaceId, authority.agentId, authority.controlSnapshot.project_id)
        ? { isolatedProjectId: authority.controlSnapshot.project_id } : {}),
      query,
      objectTypes,
      maxResults: effectiveRetrievalMaximum(preferences.max_candidates, scope.retrieval_max_candidates),
      mode,
      excludedRefs: [
        ...refs(setup.excluded_refs_json),
        ...scope.excluded_source_ids,
      ],
      allowedRefs: scope.allowed_source_ids,
      egressDestination: authority.egressDestination,
    };
  }
}

/** Stamps context-taint fields from the canonical source, not the instructing user. */
export function retrievalContextSourceAttribution(canonical: {
  ownerUserId: string | null;
  visibility: string | null;
}): {
  ownerUserId: string | null;
  visibility: ContextItem["visibility"];
} {
  return {
    ownerUserId: canonical.ownerUserId,
    visibility: isContentVisibility(canonical.visibility) ? canonical.visibility : "private",
  };
}

export function createProductionRetrievalAuthorization(db: Pool): RetrievalContextAuthorizationPort {
  return new PgRetrievalAuthorization(db);
}

class PgRetrievalAuthorization implements RetrievalContextAuthorizationPort {
  constructor(private readonly db: Pool) {}

  async authorize({ request, result: retrieved }: Parameters<RetrievalContextAuthorizationPort["authorize"]>[0]) {
    const result = await this.db.query<{ snapshot_json: unknown }>(
      `SELECT snapshot_json FROM execution_control_snapshots
        WHERE id=$1 AND space_id=$2`,
      [request.executionControlSnapshotId, request.spaceId],
    );
    const snapshot = protocol.ExecutionControlSnapshotSchema.parse(result.rows[0]?.snapshot_json);
    if (snapshot.agent_id !== request.agentId) throw new Error("Retrieval Agent does not match execution authority");
    const globalEligible = snapshot.egress.sensitivity_ceiling === "highly_restricted"
      && (snapshot.egress.destination_type === "local_runtime"
        || (snapshot.egress.destination_type === "local_cli"
          && snapshot.egress.external_egress_allowed)
        || (snapshot.egress.destination_id !== null
          && snapshot.egress.allowed_provider_ids.includes(snapshot.egress.destination_id)));
    const adapter = registry.adapterFor(retrieved.object_type);
    const canonical = await adapter?.loadCanonical(
      this.db,
      request.spaceId,
      retrieved.object_type,
      retrieved.object_id,
    );
    if (!canonical) throw new Error("Retrieval source disappeared during Runtime Context planning");
    const publication = retrieved.object_type === "project_public_summary" ? projectSummaryPublication(retrieved) : null;
    const versionMatches = retrieved.object_type !== "project_public_summary" || (publication !== null
      && publication.publication_id === canonical.summaryPublication?.publication_id
      && publication.source_draft_version === canonical.summaryPublication?.source_draft_version);
    const sourceIds = canonical.sourceConnectionIds;
    const [sourceSnapshots, settings] = await Promise.all([
      loadSourcePolicySnapshots(this.db, request.spaceId, sourceIds),
      readSpaceRetrievalSettings(this.db, request.spaceId),
    ]);
    const destination = request.egressDestination ?? "internal_process";
    const eligible = globalEligible && versionMatches && retrievalEgressAllowed({
      object_type: retrieved.object_type,
      object_id: retrieved.object_id,
      source_connection_ids: sourceIds,
    }, {
      externalEgressEnabled: settings.externalEgressEnabled,
      destination,
      sourcePolicies: sourceEgressPoliciesForSnapshots(sourceSnapshots),
    });
    return {
      sensitivity: "highly_restricted" as const,
      ...retrievalContextSourceAttribution(canonical),
      egressEligible: eligible,
      revalidation: {
        status: "live" as const,
        checked_at: new Date().toISOString(),
        execution_control_snapshot_id: snapshot.id,
        checked_by: "retrieval_engine_and_execution_control",
        source_updated_at: canonical.updatedAt,
        source_connection_ids: sourceIds,
        ...publication,
      },
    };
  }
}

export function createProductionRuntimeContextPlanningService(
  db: Pool,
  config?: ServerConfig,
): RuntimeContextPlanningService {
  const retrieval = new RetrievalCoordinator(
    new RuntimeContextRetrievalEngine(db),
    new PgRetrievalAuthorization(db),
  );
  return new RuntimeContextPlanningService(
    new RuntimeContextAcquisitionComposition(
      new PgAuthorityProvider(db),
      new PgDirectProvider(db, config),
      new PgExplicitProvider(db),
      new PgCheckpointContinuityProvider(db),
      new PgRetrievalIntentProvider(db),
      retrieval,
    ),
    new ContextWindowReconciliationRepository(db),
  );
}

class RuntimeContextRetrievalEngine {
  private readonly searchService: RetrievalSearchService;
  constructor(private readonly db: Pool) {
    this.searchService = new RetrievalSearchService(db, registry);
  }

  async search(input: Parameters<RetrievalSearchService["search"]>[0] & { isolatedProjectId?: string }) {
    const isolated = input.isolatedProjectId;
    const inProject = async (items: readonly RetrievalProjectRef[]) => {
      const byItem = await retrievalProjectsByItem(this.db, input.spaceId, items);
      return new Set([...byItem].filter(([, projects]) =>
        projects.length && projects.every(project => project === isolated)).map(([key]) => key));
    };
    // The isolated Project joins the caller's scope inside search (before
    // ranking, truncation and each graph hop) and is checked again on delivery.
    const callerScope = input.candidateScope;
    const candidateScope: RetrievalCandidateScope | undefined = isolated ? {
      // The caller's refs still narrow SQL; the Project is decided by `admits`.
      ...(callerScope?.refs ? { refs: callerScope.refs } : {}),
      async admits(candidates) {
        const admitted = callerScope ? await callerScope.admits(candidates) : null;
        return inProject(admitted ? candidates.filter(c => admitted.has(`${c.objectType}:${c.objectId}`)) : candidates);
      },
    } : callerScope;
    const result = await this.searchService.search({ ...input, candidateScope, skipAudit: true });
    if (!isolated) return result;
    const eligible = await inProject(result.items.map(item => ({ objectType: item.object_type, objectId: item.object_id })));
    return { ...result, items: result.items.filter(item => eligible.has(`${item.object_type}:${item.object_id}`)), trace: undefined };
  }

  async recordReads(input: {
    spaceId: string;
    userId: string;
    agentId: string;
    runId: string | null;
    items: readonly { object_type: RetrievalObjectType; object_id: string }[];
  }): Promise<void> {
    const grouped = new Map<string, string[]>();
    for (const item of input.items) {
      const resourceType = contentResourceTypeForRetrievalObject(item.object_type);
      if (!resourceType) continue;
      const resourceIds = grouped.get(resourceType);
      if (resourceIds) resourceIds.push(item.object_id);
      else grouped.set(resourceType, [item.object_id]);
    }
    const audit = new ContentAccessAuditService(this.db);
    for (const [resourceType, resourceIds] of grouped) {
      await audit.recordReads({
        spaceId: input.spaceId,
        resourceType,
        resourceIds,
        viewerUserId: input.userId,
        agentId: input.agentId,
        // Same-owner injected items are attributed to the executing Run (ADR 0030); B11 rows stay cross-person.
        runId: input.runId,
        actionId: input.runId ? "runtime_context.retrieval" : null,
        accessType: "context_injection",
        reason: "runtime context retrieval",
      });
    }
  }
}

async function loadSetup(db: Pool, request: RuntimeContextPlanningRequest): Promise<SetupRow> {
  const result = await db.query<SetupRow>(
    `SELECT id, version, scope_kind, project_id, agent_id, retrieval_preferences_json,
            pinned_refs_json, excluded_refs_json
       FROM work_context_setups
      WHERE space_id=$1 AND work_context_scope_id=$2 AND user_id=$3 AND version=$4
        AND version=(SELECT max(active.version) FROM work_context_setups active
                      WHERE active.space_id=$1 AND active.work_context_scope_id=$2 AND active.user_id=$3)`,
    [request.identity.spaceId, request.turn.work_context_scope_id, request.identity.userId, request.turn.expected_setup_version],
  );
  if (!result.rows[0]) throw new Error("Requested Work Context Setup version is unavailable");
  return result.rows[0];
}

async function loadInvocationRun(
  db: Pool,
  context: PgRuntimeContextAcquisitionRepository,
  request: RuntimeContextPlanningRequest,
) {
  const invocationId = "invocationId" in request && typeof request.invocationId === "string"
    ? request.invocationId
    : null;
  if (invocationId && request.turn.current_message_ref.type === "run_request"
    && request.turn.current_message_ref.id !== invocationId) {
    throw new Error("Run request reference does not match the active invocation");
  }
  const messageRun = !invocationId && request.turn.current_message_ref.type === "message"
    ? (await db.query<{ run_id: string | null }>(
        `SELECT run_id
           FROM messages
          WHERE id=$1 AND space_id=$2 AND user_id=$3 AND role='user'`,
        [request.turn.current_message_ref.id, request.identity.spaceId, request.identity.userId],
      )).rows[0]?.run_id ?? null
    : null;
  const runId = invocationId
    ?? (request.turn.current_message_ref.type === "run_request"
      ? request.turn.current_message_ref.id
      : messageRun);
  if (!runId) throw new Error("Runtime Context invocation Run is unavailable");
  return context.loadRun(request.identity.spaceId, runId);
}

function syntheticRunRequestMessage(
  run: { id: string; session_id: string | null; prompt: string | null; instruction: string | null },
  request: RuntimeContextPlanningRequest,
): MessageOut {
  return {
    id: run.id,
    session_id: run.session_id ?? request.turn.work_context_scope_id,
    space_id: request.identity.spaceId,
    user_id: request.identity.userId,
    sender_agent_id: null,
    role: "user",
    content: runRequestText(run),
    metadata_json: null,
    created_at: new Date(0).toISOString(),
  };
}

export function isRoomConversation(value: unknown): boolean {
  return record(value).execution_mode === "room_conversation.v1";
}

/**
 * Whether the Room layer already put this turn's increment — and so its
 * briefing references — into the recipient instruction: only for a resumed
 * host session (`agentGroups/service.ts`; a fresh one is sent no transcript).
 */
export function briefingReferencesInRecipientInstruction(modelOverride: unknown): boolean {
  return record(record(modelOverride).host_thread).fresh === false;
}

export function roomRoutingInstruction(value: unknown): string | null {
  const routing = record(record(value).room_turn_routing);
  if (routing.schema_version !== "room_turn_routing.v1") return null;
  const segments = Array.isArray(routing.recipient_segments)
    ? routing.recipient_segments.map(record)
    : [];
  const currentIndex = nonnegativeInteger(routing.current_segment_index);
  const currentRecipient = stringValue(routing.current_recipient_agent_id);
  if (currentIndex === null || !currentRecipient || segments.length === 0) return null;
  // One segment is the whole message, already delivered as the current input
  // and named as the assigned task; there is nothing to route.
  if (segments.length === 1) return null;
  const lines = segments.map((segment, index) => {
    const labels = Array.isArray(segment.recipient_labels)
      ? segment.recipient_labels.filter((label): label is string => typeof label === "string")
      : [];
    const recipients = Array.isArray(segment.recipient_agent_ids)
      ? segment.recipient_agent_ids.filter((id): id is string => typeof id === "string")
      : [];
    const current = index === currentIndex && recipients.includes(currentRecipient);
    return `${index + 1}. ${(labels.length ? labels : recipients).join(", ")}${current ? " (this run)" : ""}\n   Task: ${current ? "see [Assigned task for this Room turn]" : stringValue(segment.task) ?? ""}`;
  });
  return [
    "Room turn routing context:",
    "The user's canonical Room message was split into multiple auditable recipient runs.",
    `Routing mode: ${stringValue(routing.routing_mode) ?? "direct"}`,
    `Recipient segments:\n${lines.join("\n")}`,
  ].join("\n\n");
}

function normalizeOwned(input: {
  authority: RuntimeContextAuthoritySnapshot;
  request: RuntimeContextPlanningRequest;
  sourceRef: { type: string; id: string; version?: string | null };
  selection: "required" | "pinned" | "ranked";
  semanticRole: "delegated_instruction" | "user_input" | "reference_data";
  trust: "system_approved" | "user_confirmed" | "domain_approved" | "derived" | "external_untrusted";
  text: string;
  acquisition?: "direct" | "explicit" | "continuity";
  conflictKey?: string | null;
  revalidation?: Record<string, unknown>;
  sensitivity?: ContextItem["sensitivity"];
  rank?: number | null;
  structuredPayload?: Record<string, unknown>;
  identityKey?: string;
}): ContextItem {
  const control = input.authority.controlSnapshot;
  const sensitivity = input.sensitivity ?? "highly_restricted";
  const egressEligible = contextEgressEligible(input.authority, sensitivity);
  return normalizeContextItem({
    sourceRef: input.sourceRef,
    acquisition: input.acquisition ?? "direct",
    selection: input.selection,
    semanticRole: input.semanticRole,
    trust: input.trust,
    sensitivity,
    visibility: "private",
    ownerUserId: input.request.identity.userId,
    spaceId: input.request.identity.spaceId,
    egressEligible,
    text: input.text,
    rank: input.rank,
    structuredPayload: input.structuredPayload,
    identityKey: input.identityKey,
    revalidation: {
      status: "live",
      checked_at: new Date().toISOString(),
      execution_control_snapshot_id: control.id,
      egress_destination: input.authority.egressDestination,
      ...(input.revalidation ?? {}),
    },
    conflictKey: input.conflictKey,
  });
}

function contextEgressEligible(
  authority: RuntimeContextAuthoritySnapshot,
  sensitivity: ContextItem["sensitivity"],
): boolean {
  const control = authority.controlSnapshot;
  return sensitivityRank(sensitivity) <= sensitivityRank(control.egress.sensitivity_ceiling)
    && (control.egress.destination_type === "local_runtime"
      || (control.egress.destination_type === "local_cli"
        && control.egress.external_egress_allowed)
      || (control.egress.destination_id !== null
        && control.egress.allowed_provider_ids.includes(control.egress.destination_id)));
}

function supervisorRetryContext(errorJson: unknown): string | null {
  const error = record(errorJson);
  if (error.error_code !== "supervisor_retry_scheduled") return null;
  const reasonCode = stringValue(error.reason_code);
  const attemptNumber = typeof error.attempt_number === "number"
    && Number.isInteger(error.attempt_number) && error.attempt_number > 0
    ? error.attempt_number
    : null;
  if (!reasonCode || attemptNumber === null) return null;
  return [
    "[Supervisor retry]",
    `This is physical attempt ${attemptNumber}.`,
    `The previous attempt did not complete acceptably (${reasonCode}).`,
    retryTaskInstruction(reasonCode),
  ].join("\n");
}

/** sha256 over the standing items' source refs, in Delivery order: versions, not text. */
export function standingItemsDigest(refs: ReadonlyArray<{ type: string; id: string; version?: string | null }>): string {
  return createHash("sha256")
    .update(JSON.stringify(refs.map((ref) => [ref.type, ref.id, ref.version ?? null])))
    .digest("hex");
}

export function groupedAgentIdentityContext(run: {
  run_group_id: string | null;
  agent_name: string | null;
}): string | null {
  if (!run.run_group_id) return null;
  const label = stringValue(run.agent_name) ?? "the current room agent";
  return [
    "Agent room execution context:",
    `- You are ${label} for this run.`,
    "- If the user message includes a structured @mention matching your name, treat it as addressing you directly.",
    "- Do not claim to be the room manager or another room member unless this run's agent identity is that agent.",
    "- Internal agent IDs, run IDs, UUIDs, and tool identifiers are system details. Do not include them in user-facing replies unless the user explicitly asks for audit/debug identifiers.",
  ].join("\n");
}

function refs(value: unknown): Array<{ type: string; id: string; version?: string | null }> {
  if (!Array.isArray(value)) return [];
  return value.filter((candidate): candidate is { type: string; id: string; version?: string | null } =>
    Boolean(candidate && typeof candidate === "object"
      && typeof (candidate as { type?: unknown }).type === "string"
      && typeof (candidate as { id?: unknown }).id === "string"));
}

function objectTypesForDomains(domains: string[]): RetrievalObjectType[] {
  const available = new Set(registry.objectTypes());
  const aliases: Record<string, RetrievalObjectType[]> = {
    memory: ["memory_entry"],
    projects: ["project_public_summary"],
    knowledge: ["knowledge_item", "note", "source", "claim"],
    sources: ["source_item", "extracted_evidence"],
    inquiry: ["inquiry_thread"],
  };
  return [...new Set(domains.flatMap((domain) => aliases[domain] ?? (available.has(domain as RetrievalObjectType) ? [domain as RetrievalObjectType] : [])))];
}

function assertExplicitControls(
  authority: RuntimeContextAuthoritySnapshot,
  pinned: readonly { type: string; id: string }[],
  oneOff: readonly { type: string; id: string }[],
): void {
  const scope = authority.controlSnapshot.readable_scope;
  const unrestricted = scope.unrestricted_source_categories.includes("explicit_reference");
  const allowedTypes = new Set(scope.explicit_reference_types);
  const allowedIds = new Set(scope.allowed_source_ids.map(refKey));
  const excludedIds = new Set(scope.excluded_source_ids.map(refKey));
  if (scope.explicit_reference_max !== null && pinned.length + oneOff.length > scope.explicit_reference_max) {
    throw new Error("Explicit reference count exceeds immutable execution controls");
  }
  for (const ref of oneOff) {
    if ((!unrestricted && !allowedTypes.has(ref.type))
      || (allowedIds.size > 0 && !allowedIds.has(refKey(ref)))
      || excludedIds.has(refKey(ref))) {
      throw new Error("One-off reference is prohibited by immutable execution controls");
    }
  }
  const ceiling = scope.explicit_reference_sensitivity_ceiling;
  if (oneOff.length > 0 && ceiling !== null && sensitivityRank("normal") > sensitivityRank(ceiling)) {
    throw new Error("One-off reference exceeds immutable sensitivity controls");
  }
}

function effectiveRetrievalMaximum(setupValue: unknown, controlValue: number | null): number {
  const requested = nonnegativeInteger(setupValue);
  if (requested !== null && controlValue !== null && requested > controlValue) {
    throw new Error("Work Context retrieval limit exceeds immutable execution controls");
  }
  return Math.min(50, requested ?? controlValue ?? 10);
}

export async function revalidateExecutionDestination(
  db: Pool,
  control: Pick<RuntimeContextAuthoritySnapshot["controlSnapshot"], "space_id" | "egress">,
  run: { runtime_key?: string | null; model_override_json?: unknown; runtime_profile_snapshot_json?: unknown },
): Promise<RetrievalEgressDestination> {
  const runtimeKey = run.runtime_key ?? null;
  if (control.egress.destination_type !== "model_provider") {
    const cli = isVendorCliAdapter(runtimeKey);
    if (cli) {
      if (control.egress.destination_type !== "local_cli"
        || control.egress.destination_id !== runtimeKey
        || !control.egress.external_egress_allowed) {
        throw new Error("Execution CLI adapter is not authorized by the control snapshot");
      }
      if (!(await readSpaceRetrievalSettings(db, control.space_id)).externalEgressEnabled) {
        throw new Error("External CLI egress is no longer authorized");
      }
      return "external_provider";
    }
    if (control.egress.destination_type !== "local_runtime") {
      throw new Error("Execution local runtime is not authorized by the control snapshot");
    }
    return "internal_process";
  }
  const providerId = control.egress.destination_id;
  if (!providerId || !control.egress.allowed_provider_ids.includes(providerId)) {
    throw new Error("Execution provider is not authorized by the control snapshot");
  }
  const result = await db.query<{
    space_id: string;
    provider_type: string;
    base_url: string | null;
    config_json: unknown;
    default_model: string | null;
    capabilities_json: unknown;
  }>(
    `SELECT provider.space_id, provider.provider_type, provider.base_url, provider.config_json,
            provider.default_model, provider.capabilities_json
       FROM model_provider_space_grants provider_grant
       JOIN model_providers provider
         ON provider.id=provider_grant.provider_id
      WHERE provider_grant.space_id=$1 AND provider_grant.provider_id=$2
        AND provider_grant.enabled=TRUE AND provider.enabled=TRUE`,
    [control.space_id, providerId],
  );
  const provider = result.rows[0];
  if (!provider) throw new Error("Execution model-provider grant is no longer active");
  // Held to the route the Run's sends take (`routedRuntimeProviderDestination`), as its lease will be minted.
  const destination = await routedRuntimeProviderDestination(
    db,
    runtimeKey,
    { ...provider, model: effectiveRunProviderModel(run, { ...provider, available_models: availableModels(provider.capabilities_json) }) },
    { providerId, spaceId: control.space_id },
    control.space_id,
  );
  if (destination === "external_provider") {
    const settings = await readSpaceRetrievalSettings(db, control.space_id);
    if (!settings.externalEgressEnabled || !control.egress.external_egress_allowed) {
      throw new Error("External model egress is no longer authorized");
    }
  }
  return destination;
}

function refKey(ref: { type: string; id: string }): string {
  return `${ref.type}:${ref.id}`;
}

function sensitivityRank(value: string): number {
  return ["normal", "sensitive", "restricted", "highly_restricted"].indexOf(value);
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function nonnegativeInteger(value: unknown): number | null {
  return Number.isInteger(value) && Number(value) >= 0 ? Number(value) : null;
}
