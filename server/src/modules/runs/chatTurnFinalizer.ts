import { gmailDigestRunContext } from "./gmailDigestContract.js";
import { WECHAT_MODEL_UNAVAILABLE } from "./wechatReplyStatus.js";
import { producingOutputRef } from "../hosts/runOutputDelivery.js";
import { RUN_NOTICE_KEY, RUN_OUTPUT_LINK_PREFIX, TurnOutputRefSchema, roomFailurePrefix } from "@rainver/protocol";
import type {
  AssistantMessage,
  ChatTurnCompletion,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { resolveAgentActorId } from "../../db/actorResolver.js";
import {
  actionPreviewsForViewer,
  loadProjectChatActionPreviews,
  sharedActionPreviews,
} from "../agents/projectChatActionPreviews.js";
import { runExecutionPolicy } from "./executionPolicyRuntime.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { RuntimeContextContinuityService } from "../runtimeContext/continuity/service.js";
import { runOutputResult } from "./orchestrationResults.js";
import { askedUserFromRunOutput, awaitingAnswerReply } from "./vendorQuestion.js";
import {
  PgRunRepository,
  type AgentRunRecord,
  type RunRecord,
} from "./repository.js";
import { handoffArtifactIdForRun } from "../agentGroups/sessionHandoff.js";
import { RoomDiscussionService } from "../rooms/discussionService.js";
import { InvocationAuthorityNotFoundError } from "../runtimeContext/continuity/service.js";
import { nonBlankString, objectValue } from "../routeUtils/values.js";

const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "degraded",
  "cancelled",
  "orphaned",
]);

interface ChatTurnMetadata {
  schema_version: "chat_turn.v1";
  session_id: string;
  user_id: string;
  user_message_id: string;
  agent_id: string;
  agent_version_id: string;
  project_id: string | null;
  room_id?: string | null;
}

export interface ChatTurnFinalizerDeps {
  sessions?: Pick<PgSessionRepository, "addAssistantMessageForRun">
    & Partial<Pick<PgSessionRepository, "addRoomAgentMessageForRun">>;
  loadActionPreviews?: typeof loadProjectChatActionPreviews;
  continuity?: Pick<RuntimeContextContinuityService, "finalizeChatTurn">;
  /** Ensures the Agent's actor row exists and returns its id (`db/actorResolver`). */
  resolveAgentActorId?: (spaceId: string, agentId: string) => Promise<string>;
  /** Advances a Room discussion once a wave's last turn completes. */
  discussions?: Pick<RoomDiscussionService, "afterTurnFinalized">;
}

/** Append a coordinator's interim reply through the canonical conversation append path. */
export function appendRunInterimReply(db: ConstructorParameters<typeof PgSessionRepository>[0],
  input: Parameters<PgSessionRepository["addRoomAgentInterimMessage"]>[0]) {
  return new PgSessionRepository(db).addRoomAgentInterimMessage(input);
}

export async function finalizeChatTurn(
  config: ServerConfig,
  repository: Pick<PgRunRepository, "appendRunEvent" | "listRunEventsPage">,
  run: RunRecord,
  deps: ChatTurnFinalizerDeps = {},
): Promise<ChatTurnCompletion | null> {
  if (run.execution_kind !== "agent") return null;
  const metadata = chatTurnMetadata(run.model_override_json);
  if (!metadata) return null;
  if (run.status === "waiting_for_review") {
    if (isRoomConversationRun(run)) {
      const errorJson = objectValue(run.error_json);
      const sessions = deps.sessions ?? PgSessionRepository.fromConfig(config);
      await requiredRoomMessageWriter(sessions)({
        space_id: run.space_id,
        session_id: metadata.session_id,
        sender_agent_id: metadata.agent_id,
        run_id: run.id,
        content: roomReviewReply(run),
        reviewPause: { updatedAt: run.updated_at },
        metadata: {
          ...(run.run_group_id ? { task_group_id: run.run_group_id } : {}),
          status: run.status,
          attention_kind: errorJson.supervisor_review === true
            ? "run_decision"
            : "authorization",
          ...(nonBlankString(errorJson.authorization_request_id)
            ? { authorization_request_id: nonBlankString(errorJson.authorization_request_id) }
            : {}),
          ...(nonBlankString(errorJson.error_code)
            ? { error_code: nonBlankString(errorJson.error_code) }
            : {}),
        },
      });
    }
    // A pause is not chat completion. The same Run may resume; its eventual
    // terminal reply replaces this Run-scoped notice before chat_completed.
    return null;
  }
  if (!TERMINAL_STATUSES.has(run.status)) return null;
  const existingCompletion = await repository.listRunEventsPage(
    run.space_id,
    run.id,
    {
      from_event_index: 0,
      limit: 1,
      event_type: "chat_completed",
      status: null,
    },
  );
  if (existingCompletion.items.length > 0) return null;

  const digest = gmailDigestRunContext(run);
  let outcome = chatOutcome(run);
  const wechatReply = objectValue(run.model_override_json).wechat_reply === true;
  if (wechatReply && !outcome.ok) outcome = { ok: false, error: WECHAT_MODEL_UNAVAILABLE, errorCode: outcome.errorCode };
  // Proposals belong to Runs, not Projects. Direct chat deliberately has no
  // Project and still needs the same decision card as a Room turn.
  const allActionPreviews = await (deps.loadActionPreviews ?? loadProjectChatActionPreviews)(
    getDbPool(config.databaseUrl!),
    run.space_id,
    run.id,
  );
  const actionPreviews = actionPreviewsForViewer(allActionPreviews, metadata.user_id);
  // A Room message is one shared row. Owner-only proposal text is projected
  // from the proposal table when that owner reads the Room; it must never be
  // snapshotted here for other Room readers to receive over the API.
  const persistedActionPreviews = isRoomConversationRun(run)
    ? sharedActionPreviews(allActionPreviews)
    : actionPreviews;
  let assistantMessage: AssistantMessage | null = null;
  let terminalMessageId: string | null = null;
  // A handoff turn talks to the Agent's next session, not to the Room: what
  // it produced is the handoff Artifact, and its reply is never posted.
  const handoffTurn = objectValue(objectValue(run.model_override_json).chat_turn).kind === "handoff";

  if (digest) {
    const reply = outcome.ok && !outcome.awaitingAnswer && outcome.reply.trim() ? outcome.reply : null;
    // The reply belongs to the conversation the digest was set up in: the owner's private one, or a Room or
    // the mainline, where it is the Room's message for its audience (ADR 0033 phase B).
    const message = await runExecutionPolicy(config).settleGmailDigest(getDbPool(config.databaseUrl!), run, reply, (db, content) => isRoomConversationRun(run)
      ? new PgSessionRepository(db).addRoomAgentMessageForRun({
        space_id: run.space_id, session_id: metadata.session_id, sender_agent_id: metadata.agent_id, run_id: run.id, content,
        metadata: { ...(run.run_group_id ? { task_group_id: run.run_group_id } : {}), status: run.status },
      })
      : new PgSessionRepository(db).addAssistantMessageForRun(run.space_id, metadata.user_id, metadata.session_id, run.id, { content, metadata: { gmail_result: true } }));
    if (message) {
      assistantMessage = {
        schema_version: "assistant_message.v1", id: message.id, session_id: metadata.session_id, run_id: run.id,
        content: message.content, artifact_refs: [], tool_call_refs: [], ...(isRoomConversationRun(run) ? {} : { gmail_result: true as const }), created_at: message.created_at,
      };
      terminalMessageId = message.id;
    } else {
      outcome = { ok: false, errorCode: "gmail_digest_not_delivered", error: "The Gmail digest could not be delivered. See Connectors → Gmail." };
    }
  } else if (handoffTurn) {
    // Completed below like any turn, so nothing waits on it. A summary the
    // person asked for is the one handoff turn that is announced: its
    // document is for them, and the Room is where they asked. So is one that
    // was not finished, because no other list or notice speaks of this turn.
    // An idle summary was nobody's request just now, so nothing is said of it.
    const handoff = objectValue(objectValue(run.model_override_json).handoff);
    const summaryTurn = handoff.manual_summary === true && handoff.idle !== true;
    if (summaryTurn && isRoomConversationRun(run) && metadata.room_id && config.databaseUrl) {
      const agent = run.agent_name ?? "The Agent";
      // The next turn opens only from the document of a turn that ended so (`summaryToOpenFrom`), whatever its reply said.
      const finished = run.status === "succeeded" || run.status === "degraded";
      const artifactId = finished ? await handoffArtifactIdForRun(getDbPool(config.databaseUrl), run) : null;
      await PgSessionRepository.fromConfig(config).addRoomSystemNotice(run.space_id, metadata.user_id, metadata.room_id, metadata.session_id, {
        content: artifactId
          ? `${agent} wrote a summary of this conversation${handoff.compact === true ? "; its next turn starts from it" : ""}`
          : finished
            ? `${agent} finished the summary turn without writing a summary`
            : `${agent} did not finish the summary of this conversation${outcome.ok || run.status === "cancelled" ? "" : `: ${outcome.error}`}`.slice(0, 2_000),
        metadata: {
          host_thread_id: run.host_task_thread_id ?? null,
          host_thread_event: "context_summary",
          ...(artifactId ? { execution_details: { artifact_id: artifactId } } : {}),
        },
      });
    }
  } else if (outcome.ok || outcome.reply) {
    const artifactRefs = artifactReferences(run.output_json);
    const gmailResult = run.visibility === "private" && !isRoomConversationRun(run)
      && Boolean((run.permission_snapshot_json as { plugin_tool_pins?: Record<string, unknown> } | null)?.plugin_tool_pins?.["source.gmail.mail.read"])
      && (await getDbPool(config.databaseUrl!).query(
        `SELECT 1 FROM agent_data_read_logs WHERE space_id=$1 AND run_id=$2 AND owner_user_id=$3
          AND action_id='source.gmail.mail.read' LIMIT 1`, [run.space_id, run.id, metadata.user_id])).rows.length > 0;
    // The runtime's own question ended this turn: the reply is the
    // question, marked so the person sees it is waiting on them.
    const awaitingAnswer = outcome.ok && outcome.awaitingAnswer ? { awaiting_answer: true } : {};
    const failure = outcome.ok ? {} : { status: run.status, error_code: outcome.errorCode };
    // The launch whose reply this is, so its `/__run_output__/` links open
    // that launch's files when the message is read back from history.
    // The personal Assistant's reply always names it, links or not: its history
    // rule judges a reply by the launch that produced it (`historyRecordWithheld`),
    // and a Supervisor retry of the same Run is another launch.
    const personalReply = objectValue(run.model_override_json).wechat_personal_reply === true;
    const replyRef = config.databaseUrl && (personalReply || outcome.reply?.includes(RUN_OUTPUT_LINK_PREFIX))
      ? await producingOutputRef(getDbPool(config.databaseUrl), run.space_id, run.id, run.output_json, { strict: personalReply }) : null;
    const outputRefMetadata = replyRef ? { output_ref: replyRef } : {};
    const sessions = deps.sessions ?? PgSessionRepository.fromConfig(config);
    const stored = isRoomConversationRun(run)
      ? await requiredRoomMessageWriter(sessions)({
          space_id: run.space_id,
          session_id: metadata.session_id,
          sender_agent_id: metadata.agent_id,
          run_id: run.id,
          content: outcome.reply!,
          metadata: {
            ...(run.run_group_id ? { task_group_id: run.run_group_id } : {}),
            status: run.status,
            ...failure,
            ...awaitingAnswer,
            ...outputRefMetadata,
            ...(artifactRefs.length > 0 ? { artifact_refs: artifactRefs } : {}),
            ...(persistedActionPreviews.length > 0 ? { action_previews: persistedActionPreviews } : {}),
          },
        })
      : await sessions.addAssistantMessageForRun(
          run.space_id,
          metadata.user_id,
          metadata.session_id,
          run.id,
          {
            content: outcome.reply!,
            metadata: {
              ...failure,
              ...awaitingAnswer,
              ...(gmailResult ? { gmail_result: true } : {}),
              ...outputRefMetadata,
              ...(artifactRefs.length > 0 ? { artifact_refs: artifactRefs } : {}),
              ...(persistedActionPreviews.length > 0 ? { action_previews: persistedActionPreviews } : {}),
            },
          },
          { wechatPersonal: personalReply },
        );
    if (!stored) {
      throw new Error(
        `Chat session '${metadata.session_id}' is unavailable during Run finalization`,
      );
    }
    const storedRef = TurnOutputRefSchema.safeParse(stored.metadata_json?.output_ref);
    assistantMessage = {
      schema_version: "assistant_message.v1",
      id: stored.id,
      session_id: metadata.session_id,
      run_id: run.id,
      content: stored.content,
      ...(storedRef.success ? { output_ref: storedRef.data } : {}),
      ...(gmailResult ? { gmail_result: true as const } : {}),
      artifact_refs: artifactRefs,
      tool_call_refs: actionPreviews.flatMap((preview) =>
        preview.tool_call_id ? [preview.tool_call_id] : []),
      created_at: stored.created_at,
    };
    terminalMessageId = stored.id;
  } else if (isRoomConversationRun(run)) {
    const sessions = deps.sessions ?? PgSessionRepository.fromConfig(config);
    const stored = await requiredRoomMessageWriter(sessions)({
      space_id: run.space_id,
      session_id: metadata.session_id,
      sender_agent_id: metadata.agent_id,
      run_id: run.id,
      content: wechatReply ? outcome.error : `${roomFailurePrefix(outcome.errorCode)}${outcome.error}`.slice(
        0,
        2_000,
      ),
      metadata: {
        ...(run.run_group_id ? { task_group_id: run.run_group_id } : {}),
        status: run.status,
        error_code: outcome.errorCode,
        // Not a reply: readers word it themselves. WeChat's text is already written for its reader.
        ...(wechatReply ? {} : { [RUN_NOTICE_KEY]: "failed" }),
      },
    });
    if (!stored) {
      throw new Error(
        `Room session '${metadata.session_id}' is unavailable during Run finalization`,
      );
    }
    terminalMessageId = stored.id;
  }

  const continuity = deps.continuity ?? productionContinuity(config);
  try {
    await continuity.finalizeChatTurn({
      invocationId: run.id,
      messageId: terminalMessageId,
      failedRun: !outcome.ok,
    });
  } catch (error) {
    // A Run that died before execution (routing failure, admission refusal)
    // never created an invocation authority, so there is no context to
    // finalize. Do not treat that as fatal. The reconciler would rethrow
    // and the host thread's dispatch lock would never be released.
    if (!(error instanceof InvocationAuthorityNotFoundError)) throw error;
  }
  const completion: ChatTurnCompletion = {
    schema_version: "chat_turn_completion.v1",
    session_id: metadata.session_id,
    run_id: run.id,
    ok: outcome.ok,
    reply: assistantMessage?.content ?? outcome.reply ?? null,
    error: outcome.ok ? null : outcome.error,
    error_code: outcome.ok ? null : outcome.errorCode,
    assistant_message: assistantMessage,
    ...(actionPreviews.length > 0 ? { action_previews: actionPreviews } : {}),
  };
  // The Agent's actor row is created lazily by the first executed step, so a
  // Run that died before execution (routing failure, admission refusal) has
  // none yet — resolve (upsert) it rather than violate the actor FK.
  const resolveActor = deps.resolveAgentActorId
    ?? ((spaceId: string, agentId: string) => resolveAgentActorId(getDbPool(config.databaseUrl!), spaceId, agentId));
  const actorId = await resolveActor(run.space_id, run.agent_id);
  await repository.appendRunEvent({
    run_id: run.id,
    space_id: run.space_id,
    event_type: "chat_completed",
    status: outcome.ok ? "succeeded" : "failed",
    actor_id: actorId,
    summary: outcome.ok
      ? "Chat turn completed."
      : assistantMessage ? "Chat turn completed with a reply and a verification failure." : "Chat turn completed without an assistant reply.",
    error_code: outcome.ok ? null : outcome.errorCode,
    error_message: outcome.ok ? null : outcome.error,
    metadata_json: {
      session_id: metadata.session_id,
      user_message_id: metadata.user_message_id,
      assistant_message_id: assistantMessage?.id ?? null,
    },
  });
  const roomId = isRoomConversationRun(run) ? metadata.room_id ?? null : null;
  await advanceRoomDiscussion(config, run, roomId, deps);
  return completion;
}

/**
 * How many times a terminal chat turn's finalization may fail before the
 * turn is completed as failed. A successful or degraded chat Run holds its
 * conversation until `chat_completed` (`conversationTurnTaken`), so a
 * finalization that can never succeed would otherwise block the
 * conversation for good while the worker sweep retries it every pass.
 */
export const MAX_CHAT_FINALIZATION_ATTEMPTS = 5;
const CHAT_FINALIZATION_FAILED = "chat_finalization_failed";

/**
 * Records one failed `finalizeChatTurn` for a terminal chat Run, as a
 * `warning` on the Run that the turn shows. The attempt that reaches
 * `MAX_CHAT_FINALIZATION_ATTEMPTS` completes the turn as failed instead,
 * which releases the conversation and shows the reason in the turn. The
 * attempts are counted from those durable warnings, so the bound holds
 * across worker restarts; a failure to record one leaves the count where it
 * was and the next pass tries again.
 */
export async function recordChatTurnFinalizationFailure(
  config: ServerConfig,
  repository: Pick<PgRunRepository, "appendRunEvent" | "listRunEventsPage">,
  run: RunRecord,
  error: unknown,
  deps: Pick<ChatTurnFinalizerDeps, "resolveAgentActorId" | "discussions"> = {},
): Promise<{ attempts: number; completed: boolean }> {
  if (run.execution_kind !== "agent" || !TERMINAL_STATUSES.has(run.status)) return { attempts: 0, completed: false };
  const metadata = chatTurnMetadata(run.model_override_json);
  if (!metadata) return { attempts: 0, completed: false };
  const digest = gmailDigestRunContext(run);
  const reason = digest ? "The private Gmail digest could not be stored."
    : (error instanceof Error ? error.message : String(error)).slice(0, 1_000);
  const warnings = await repository.listRunEventsPage(run.space_id, run.id, {
    from_event_index: 0,
    limit: 1_000,
    event_type: "warning",
    status: null,
  });
  const attempts = warnings.items.filter((event) => event.error_code === CHAT_FINALIZATION_FAILED).length + 1;
  if (attempts < MAX_CHAT_FINALIZATION_ATTEMPTS) {
    await repository.appendRunEvent({
      run_id: run.id,
      space_id: run.space_id,
      event_type: "warning",
      status: "warning",
      summary: `Publishing this reply failed (attempt ${attempts} of ${MAX_CHAT_FINALIZATION_ATTEMPTS}); it will be retried.`,
      error_code: CHAT_FINALIZATION_FAILED,
      error_message: reason,
      metadata_json: { session_id: metadata.session_id, attempt: attempts },
    });
    return { attempts, completed: false };
  }
  if (digest && config.databaseUrl) {
    await runExecutionPolicy(config).settleGmailDigest(getDbPool(config.databaseUrl), run, null, async () => null);
  }
  const resolveActor = deps.resolveAgentActorId
    ?? ((spaceId: string, agentId: string) => resolveAgentActorId(getDbPool(config.databaseUrl!), spaceId, agentId));
  await repository.appendRunEvent({
    run_id: run.id,
    space_id: run.space_id,
    event_type: "chat_completed",
    status: "failed",
    actor_id: await resolveActor(run.space_id, run.agent_id),
    summary: "Chat turn completed without publishing its reply.",
    error_code: CHAT_FINALIZATION_FAILED,
    error_message: `Publishing this reply failed ${attempts} times: ${reason}`,
    metadata_json: {
      session_id: metadata.session_id,
      user_message_id: metadata.user_message_id,
      assistant_message_id: null,
      finalization_attempts: attempts,
    },
  });
  await advanceRoomDiscussion(config, run, isRoomConversationRun(run) ? metadata.room_id ?? null : null, deps);
  return { attempts, completed: true };
}

/**
 * The turn is complete; if it was the last of its wave, the wave's replies
 * decide the next one (a discussion, or its conclusion). Never a reason to
 * fail the turn itself: a busy conversation is retried by a job, and
 * anything else is logged and left to the next turn.
 */
async function advanceRoomDiscussion(
  config: ServerConfig,
  run: AgentRunRecord,
  roomId: string | null,
  deps: Pick<ChatTurnFinalizerDeps, "discussions">,
): Promise<void> {
  if (!isRoomConversationRun(run) || !roomId || !config.databaseUrl) return;
  try {
    await (deps.discussions ?? new RoomDiscussionService(config, getDbPool(config.databaseUrl)))
      .afterTurnFinalized(run);
  } catch (error) {
    process.stderr.write(`[rooms] discussion advance after run ${run.id} failed: ${String((error as Error)?.message ?? error)}\n`);
  }
}

function productionContinuity(config: ServerConfig): RuntimeContextContinuityService {
  if (!config.databaseUrl) throw new Error("Runtime Context continuity requires the database");
  return new RuntimeContextContinuityService(getDbPool(config.databaseUrl));
}

function requiredRoomMessageWriter(
  sessions: Pick<PgSessionRepository, "addAssistantMessageForRun">
    & Partial<Pick<PgSessionRepository, "addRoomAgentMessageForRun">>,
): PgSessionRepository["addRoomAgentMessageForRun"] {
  if (!sessions.addRoomAgentMessageForRun) {
    throw new Error("Room chat finalization requires the Room message writer");
  }
  return sessions.addRoomAgentMessageForRun.bind(sessions);
}

function isRoomConversationRun(run: AgentRunRecord): boolean {
  return objectValue(run.model_override_json).execution_mode
    === "room_conversation.v1";
}

function chatTurnMetadata(value: unknown): ChatTurnMetadata | null {
  const root = objectValue(value);
  const chatTurn = objectValue(root.chat_turn);
  if (
    chatTurn.schema_version !== "chat_turn.v1" ||
    !nonBlankString(chatTurn.session_id) ||
    !nonBlankString(chatTurn.user_id) ||
    !nonBlankString(chatTurn.user_message_id) ||
    !nonBlankString(chatTurn.agent_id) ||
    !nonBlankString(chatTurn.agent_version_id)
  ) {
    return null;
  }
  return {
    schema_version: "chat_turn.v1",
    session_id: nonBlankString(chatTurn.session_id)!,
    user_id: nonBlankString(chatTurn.user_id)!,
    user_message_id: nonBlankString(chatTurn.user_message_id)!,
    agent_id: nonBlankString(chatTurn.agent_id)!,
    agent_version_id: nonBlankString(chatTurn.agent_version_id)!,
    project_id: nonBlankString(chatTurn.project_id),
    room_id: nonBlankString(chatTurn.room_id),
  };
}

/** The reply (or failure) a finished agent Run produced, as a chat turn reads it. */
export function runReplyOutcome(run: AgentRunRecord): ReturnType<typeof chatOutcome> {
  return chatOutcome(run);
}

function chatOutcome(
  run: AgentRunRecord,
): { ok: true; reply: string; awaitingAnswer?: true } | {
  ok: false;
  error: string;
  errorCode: string;
  reply?: string;
} {
  const outputEnvelope = objectValue(run.output_json);
  const output = runOutputResult(run.output_json);
  const reply =
    nonBlankString(outputEnvelope.summary) ??
    nonBlankString(output.output_text) ??
    "";
  // A degraded managed Run can still contain the complete model reply. The
  // degraded status records a non-blocking tool/materialization warning; it
  // must not replace usable conversation output with a synthetic failure —
  // nor drop a question the runtime stopped to ask.
  const asked = run.status === "succeeded" || run.status === "degraded" ? askedUserFromRunOutput(run.output_json) : null;
  if (asked) return { ok: true, reply: awaitingAnswerReply(asked, reply), awaitingAnswer: true };
  if (run.status === "succeeded"
    && objectValue(run.model_override_json).wechat_personal_reply === true
    && objectValue(run.model_override_json).wechat_reply !== true
    && !reply) {
    return { ok: false, errorCode: "assistant_reply_missing", error: "The model ended the turn without a usable reply." };
  }
  if (run.status === "succeeded" || (run.status === "degraded" && reply)) {
    return { ok: true, reply };
  }
  if (run.status !== "succeeded") {
    const errorJson = objectValue(run.error_json);
    const errorCode = nonBlankString(errorJson.error_code) ?? "run_failed";
    const error =
      nonBlankString(errorJson.error_text) ??
      nonBlankString(errorJson.error) ??
      `The assistant run ended with status '${run.status}'.`;
    // Validation failure is a fact about the work, not a reason to discard the
    // runtime's completed explanation. Retain failed status and show both.
    const failedReply = errorCode === "verification_failed" && reply
      ? `${reply}\n\n${/[\u3400-\u9fff]/.test(reply) ? "本轮校验未通过：" : "Run verification did not pass: "}${error}`
      : undefined;
    return { ok: false, error, errorCode, ...(failedReply ? { reply: failedReply } : {}) };
  }
  return { ok: true, reply };
}

function roomReviewReply(run: AgentRunRecord): string {
  const errorJson = objectValue(run.error_json);
  const reason = nonBlankString(errorJson.error_text)
    ?? nonBlankString(errorJson.error)
    ?? nonBlankString(run.error_message)
    ?? "The run cannot continue without your input.";
  if (errorJson.supervisor_review === true) {
    return [
      "I couldn't complete this request automatically and need your decision before retrying.",
      "",
      `Reason: ${reason}`,
      "",
      "Open the Run details below to retry or abandon this attempt.",
    ].join("\n").slice(0, 2_000);
  }
  return [
    "I need your approval before I can continue.",
    "",
    `Reason: ${reason}`,
    "",
    "Open the review request below to approve or reject it.",
  ].join("\n").slice(0, 2_000);
}

function artifactReferences(value: unknown): string[] {
  const materialization = runOutputResult(value).materialization;
  if (!Array.isArray(materialization)) return [];
  return [...new Set(materialization.flatMap((item) => {
    const artifactId = nonBlankString(objectValue(item).artifact_id);
    return artifactId ? [artifactId] : [];
  }))];
}
