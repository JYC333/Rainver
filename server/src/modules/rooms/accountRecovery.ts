import { latestConversationSummary, summaryCoversUntil } from "../agentGroups/conversationSummaryRead.js";
import { loadHandoffText } from "../agentGroups/sessionHandoff.js";
import { prepareRoomPrompt } from "../agentGroups/roomPrompt.js";
import { roomAudience } from "./threadReferences.js";
import { lockScopedNoteSession } from "../agents/scopedNoteContext.js";
import { conversationModel, decideAccount, loadAccountStates } from "../hosts/accountSelection.js";
import { openAccountThread } from "../hosts/conversationAccountBinding.js";
import { PgHostThreadRepository } from "../hosts/threadRepository.js";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import { runModelSelection } from "../runs/runModelSelection.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../runs/retryPolicy.js";
import { accountRef, chosenInstallation, contextResetAt, effectiveAccountChoice } from "../sessions/accountChoice.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { accountLabel, nativeLoginOfRun, type SubscriptionLogin } from "./subscriptionLogins.js";

/**
 * Interrupted work goes on with another account of the same CLI copy
 * (`modules/rooms.md`, "Conversation accounts"): only one the person ticked
 * for automatic choice, or the one they have since fixed the conversation to.
 */
interface AccountTarget {
  installation: string;
  login: SubscriptionLogin;
  /** An automatic choice made it; otherwise the person named the account. */
  automatic: boolean;
}

/** Null when the Run stays: no such choice, or no ticked account that offers its model has room. */
export async function otherAccountForRun(db: Queryable, run: RunRecord, now = new Date()): Promise<{
  target: AccountTarget | null; automatic: boolean; earliest_reset: string | null;
} | null> {
  if (!run.session_id || !run.agent_id || !run.host_task_thread_id || objectValue(run.model_override_json).execution_mode !== "room_conversation.v1") return null;
  const login = await nativeLoginOfRun(db, run.space_id, run.id);
  if (!login) return null;
  const thread = (await db.query<{ runtime_key: string; runtime_installation: string; capabilities_json: unknown; profile_key: string; profile_installation: string | null }>(
    `SELECT thread.runtime_key, thread.runtime_installation, host.capabilities_json,
            profile.runtime_key AS profile_key, profile.runtime_installation AS profile_installation
       FROM host_threads thread JOIN hosts host ON host.id = thread.execution_host_id AND host.status <> 'revoked'
       JOIN session_conversation_backends binding ON binding.space_id = thread.space_id AND binding.session_id = thread.session_id AND binding.agent_id = thread.agent_id
       JOIN agent_runtime_profiles profile ON profile.id = binding.runtime_profile_id
      WHERE thread.id = $1 AND thread.container_kind = 'conversation' AND thread.delegation_id IS NULL AND thread.status <> 'closed'
      ORDER BY binding.created_at LIMIT 1`,
    [run.host_task_thread_id],
  )).rows[0];
  if (!thread) return null;
  const conversation = { spaceId: run.space_id, sessionId: run.session_id, agentId: run.agent_id };
  const { choice } = await effectiveAccountChoice(db, { ...conversation, hostId: login.host_id, runtimeKey: login.runtime_key });
  if (!choice) return null;
  const installation = chosenInstallation({ runtime_key: thread.profile_key, runtime_installation: thread.profile_installation }, thread, choice);
  if (!installation || thread.profile_key !== thread.runtime_key) return null;
  const selection = runModelSelection(run.model_override_json, "failed");
  const saved = await conversationModel(db, conversation, thread.capabilities_json, login.runtime_key, installation);
  const accounts = await loadAccountStates(db, {
    target: conversation, hostId: login.host_id, runtimeKey: login.runtime_key, installation, capabilities: thread.capabilities_json, now,
    model: selection.reported ?? selection.requested ?? saved.model,
    // What the Run was asked for: the name a runtime reports need not be one its list uses.
    chosen: selection.requested ?? saved.chosen,
  });
  const current = accountRef(thread.runtime_installation);
  const next = choice.mode === "fixed" ? choice.account : decideAccount({ choice, accounts, current, warm: true });
  const account = next === current ? undefined : accounts.find(entry => entry.ref === next && entry.usable);
  const resets = choice.mode === "auto"
    ? accounts.filter(entry => entry.usable && entry.offers_model && choice.accounts.includes(entry.ref) && entry.resets_at && Date.parse(entry.resets_at) > now.getTime()).map(entry => entry.resets_at!) : [];
  return {
    automatic: choice.mode === "auto",
    target: account ? { installation: account.installation, automatic: choice.mode === "auto",
      login: { ...login, installation: account.installation, native_account_label: account.label } } : null,
    earliest_reset: resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
  };
}

/**
 * Puts a held Run on the target account: a new CLI session, opened with the
 * Rainver-held summary and recent messages, on the same files. Call with the
 * conversation's locks and the Run row held. False when its thread is in use.
 */
export async function moveHeldRun(db: Queryable, run: RunRecord, target: AccountTarget): Promise<boolean> {
  const threads = new PgHostThreadRepository(db);
  const thread = await threads.getById(run.host_task_thread_id!);
  const userId = run.instructed_by_user_id ?? run.owner_user_id;
  if (!thread || thread.status === "closed" || !userId || !run.session_id || !run.agent_id) return false;
  await db.query("SELECT id FROM host_threads WHERE id = $1 FOR UPDATE", [thread.id]);
  const others = await db.query(
    `SELECT 1 FROM runs WHERE host_task_thread_id = $1 AND id <> $2
       AND status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency') LIMIT 1`, [thread.id, run.id]);
  if (others.rows.length || (thread.dispatch_lock_id && thread.dispatch_lock_id !== run.id)) return false;
  const conversation = { spaceId: run.space_id, sessionId: run.session_id, agentId: run.agent_id };
  const override = objectValue(run.model_override_json), host = objectValue(override.host_thread), turn = objectValue(override.chat_turn);
  // The refusal stays with the account that refused, whatever thread the Run is on from here.
  await db.query(
    `UPDATE run_attempts SET error_json = COALESCE(NULLIF(error_json, 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('quota_login', $4::jsonb)
      WHERE space_id = $1 AND run_id = $2 AND error_code = $3 AND NOT (COALESCE(NULLIF(error_json, 'null'::jsonb), '{}'::jsonb) ? 'quota_login')`,
    [run.space_id, run.id, SUBSCRIPTION_QUOTA_EXHAUSTED, JSON.stringify({ installation: thread.runtime_installation,
      model_override: { acp_session_config: override.acp_session_config ?? null, runtime_reported_model: override.runtime_reported_model ?? null } })],
  );
  await db.query("UPDATE host_threads SET dispatch_lock_id = NULL WHERE id = $1", [thread.id]);
  if (!await threads.closeForRuntimeReplacement(thread.id)) return false;
  const next = await openAccountThread(db, threads, { ...conversation, thread, runtimeKey: thread.runtime_key,
    installation: target.installation, userId: thread.created_by_user_id, reopen: false });
  await db.query(
    `UPDATE host_threads SET execution_workspace_json = (SELECT execution_workspace_json FROM host_threads WHERE id = $2),
        last_run_id = $3, last_session_id = $4 WHERE id = $1`, [next.id, thread.id, run.id, run.session_id]);
  const opening = await openingPrompt(db, run, { ...conversation, userId, threadId: next.id, host, turn });
  await db.query(
    `UPDATE runs SET host_task_thread_id = $3, prompt = $4, model_override_json = jsonb_set(model_override_json, '{host_thread}', $5::jsonb), updated_at = now()
      WHERE space_id = $1 AND id = $2`,
    [run.space_id, run.id, next.id, opening.prompt, JSON.stringify({ schema_version: "host_thread.v1", thread_id: next.id, runtime_session_id: null, fresh: true, ...opening.identity })],
  );
  await new PgSessionRepository(db).addRoomConversationNotice(run.space_id, run.session_id, {
    content: `${accountLabel({ ...target.login, installation: thread.runtime_installation, native_account_label: await labelOf(db, thread.execution_host_id!, thread.runtime_key, thread.runtime_installation) })} has no room left for this work. It goes on with ${accountLabel(target.login)} in a new CLI session; files and history are preserved.`,
    metadata: { execution_event: "execution_agent_account_moved", execution_details: { agent_id: run.agent_id, run_id: run.id,
      previous_thread_id: thread.id, host_thread_id: next.id, automatic: target.automatic } },
  } as never);
  return true;
}

async function labelOf(db: Queryable, hostId: string, runtimeKey: string, installation: string): Promise<string | null> {
  return (await db.query<{ label: string | null }>(
    `SELECT (SELECT copy->'native_account'->>'label' FROM jsonb_array_elements(COALESCE(host.capabilities_json->'installations'->$2::text,'[]'::jsonb)) copy
        WHERE copy->>'id' = $3 LIMIT 1) AS label FROM hosts host WHERE host.id = $1`, [hostId, runtimeKey, installation])).rows[0]?.label ?? null;
}

const EARLIER_ATTEMPT = "[An earlier attempt at this turn stopped when its CLI account ran out of quota. Files it changed are still there. Check their current state before repeating any step.]";

/**
 * A Run that opened its session already carries the whole prompt. One that
 * joined a longer session was only told what was new, so it gets that
 * session's context again: its prefix (`prompt_prefix_chars`) is replaced.
 */
async function openingPrompt(db: Queryable, run: RunRecord, input: {
  spaceId: string; sessionId: string; agentId: string; userId: string; threadId: string; host: Record<string, unknown>; turn: Record<string, unknown>;
}): Promise<{ prompt: string; identity: Record<string, unknown> }> {
  const { host, turn } = input;
  const prompt = run.prompt ?? "";
  const joined = host.fresh !== true;
  if (!joined || typeof turn.user_message_id !== "string" || typeof turn.room_id !== "string") {
    return { prompt: `${prompt}\n\n${EARLIER_ATTEMPT}`, identity: { identity_digest: host.identity_digest ?? null, identity_sent: host.identity_sent === true } };
  }
  await lockScopedNoteSession(db, run);
  const room = (await db.query<{ id: string; project_id: string; is_mainline: boolean; title: string | null }>(
    "SELECT room.id, room.project_id, room.is_mainline, session.title FROM rooms room JOIN sessions session ON session.id = $3 AND session.space_id = room.space_id WHERE room.space_id = $1 AND room.id = $2",
    [run.space_id, turn.room_id, input.sessionId])).rows[0];
  const since = await contextResetAt(db, input);
  const summary = await latestConversationSummary(db, input, since);
  const handoffText = summary && room
    ? await loadHandoffText(db, run.space_id, summary.id, [input.userId, ...await roomAudience(db, run.space_id, room)]) : null;
  const opening = await prepareRoomPrompt(db, {
    spaceId: run.space_id, agentId: input.agentId, roomId: turn.room_id, sessionId: input.sessionId, currentMessageId: turn.user_message_id,
    threadId: input.threadId, threadDigest: null, resume: false, title: room?.title?.trim() || "Untitled conversation", handoffText,
    history: { after: handoffText ? await summaryCoversUntil(db, run.space_id, summary!.id) : since },
  });
  const prefix = typeof host.prompt_prefix_chars === "number" ? host.prompt_prefix_chars : 0;
  const projectContext = typeof host.project_context === "string" ? host.project_context : null;
  return {
    prompt: [projectContext, opening.context, prompt.slice(prefix), EARLIER_ATTEMPT].filter(Boolean).join("\n\n"),
    identity: { identity_digest: opening.identity.digest, identity_sent: opening.identity.sent },
  };
}
