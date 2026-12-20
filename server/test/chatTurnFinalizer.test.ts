import { MessageMetadataSchema } from "@rainver/protocol";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { finalizeChatTurn } from "../src/modules/runs/chatTurnFinalizer.js";
import type {
  RunEventInput,
  AgentRunRecord,
} from "../src/modules/runs/repository.js";

function run(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-1",
    space_id: "space-1",
    agent_id: "agent-1",
    agent_version_id: "version-1",
    execution_kind: "agent",
    status: "succeeded",
    mode: "live",
    prompt: "Hello",
    instruction: null,
    project_folder_id: null,
    session_id: "session-1",
    project_id: null,
    runtime_key: "opencode",
    model_provider_id: "provider-1",
    model_override_json: {
      chat_turn: {
        schema_version: "chat_turn.v1",
        session_id: "session-1",
        user_id: "user-1",
        user_message_id: "message-user-1",
        agent_id: "agent-1",
        agent_version_id: "version-1",
        project_id: null,
      },
    },
    output_json: {
      schema_version: "run_output.v1",
      status: "succeeded",
      summary: "Hello from the worker.",
      result: {
        materialization: [{
          kind: "artifact",
          status: "succeeded",
          artifact_id: "artifact-1",
        }],
      },
      output_manifest: [],
    },
    error_json: null,
    required_sandbox_level: "none",
    trigger_origin: "manual",
    instructed_by_user_id: "user-1",
    started_at: null,
    ended_at: "2026-07-26T10:00:01.000Z",
    ...overrides,
  };
}

function continuity(onFinalize?: () => void) {
  return {
    async finalizeChatTurn() {
      onFinalize?.();
      return { space_id: "space-1", work_context_scope_id: "run-1" } as never;
    },
  };
}

describe("finalizeChatTurn", () => {
  it("records a visible failure when the Web personal assistant returns no reply", async () => {
    const events: RunEventInput[] = [];
    const current = run({ output_json: { summary: " ", result: { output_text: "" } } });
    current.model_override_json = { ...current.model_override_json as object, wechat_personal_reply: true };
    const completion = await finalizeChatTurn(loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }), {
      async listRunEventsPage() { return { items: [], total: 0, limit: 1, offset: 0 }; },
      async appendRunEvent(event) { events.push(event); return {} as never; },
    }, current, {
      sessions: {
        async addAssistantMessageForRun() { throw new Error("An unusable reply must not be persisted"); },
      },
      resolveAgentActorId: async () => "agent-1", continuity: continuity(), async loadActionPreviews() { return []; },
    });
    expect(completion).toMatchObject({ ok: false, error_code: "assistant_reply_missing", assistant_message: null });
    expect(events[0]).toMatchObject({ event_type: "chat_completed", status: "failed", error_code: "assistant_reply_missing" });
  });

  it.each([false, true])("keeps a completed reply visible after verification fails (Room=%s)", async room => {
    const messages: Array<{ content: string; metadata?: unknown }> = [], events: RunEventInput[] = [];
    const current = run({ status: 'failed', error_json: { error_code: 'verification_failed', error_text: 'test command could not run: Host unavailable' } });
    if (room) current.model_override_json = { ...current.model_override_json as object, execution_mode: 'room_conversation.v1' };
    const stored = (content: string) => ({ id: 'saved-reply', session_id: 'session-1', space_id: 'space-1', user_id: 'user-1', role: 'assistant', content, metadata_json: null, created_at: '2026-07-26T10:00:02.000Z' });
    const completion = await finalizeChatTurn(loadConfig({ SERVER_DATABASE_URL: 'postgresql://unused/test' }), {
      async listRunEventsPage() { return { items: [], total: 0, limit: 1, offset: 0 }; },
      async appendRunEvent(event) { events.push(event); return {} as never; },
    }, current, {
      sessions: {
        async addAssistantMessageForRun(_space, _user, _session, _run, input) { messages.push(input); return stored(input.content); },
        async addRoomAgentMessageForRun(input) { messages.push(input); return { ...stored(input.content), sender_agent_id: 'agent-1' }; },
      },
      resolveAgentActorId: async () => 'agent-1', continuity: continuity(), async loadActionPreviews() { return []; },
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]!.content).toContain('Hello from the worker.');
    expect(messages[0]!.content).toContain('test command could not run: Host unavailable');
    expect(messages[0]!.metadata).toMatchObject({ status: 'failed', error_code: 'verification_failed' });
    expect(completion).toMatchObject({ ok: false, error_code: 'verification_failed', assistant_message: { id: 'saved-reply' } });
    expect(completion?.reply).toBe(messages[0]!.content);
    expect(events[0]).toMatchObject({ event_type: 'chat_completed', status: 'failed' });
  });

  it("persists one idempotent assistant message before publishing completion", async () => {
    const calls: string[] = [];
    const events: RunEventInput[] = [];
    let persistedMetadata: Record<string, unknown> | null = null;
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return { items: [], total: 0, limit: 1, offset: 0 };
        },
        async appendRunEvent(input) {
          calls.push("event");
          events.push(input);
          return {} as never;
        },
      },
      run(),
      {
        sessions: {
          async addAssistantMessageForRun(
            _spaceId,
            _userId,
            _sessionId,
            _runId,
            input,
          ) {
            calls.push("message");
            persistedMetadata = input.metadata ?? null;
            return {
              id: "message-assistant-1",
              session_id: "session-1",
              space_id: "space-1",
              user_id: "user-1",
              role: "assistant",
              content: input.content,
              metadata_json: input.metadata ?? null,
              created_at: "2026-07-26T10:00:02.000Z",
            };
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(() => calls.push("continuity")),
        // Direct chat has no Project, but its proposal is still a Run action.
        async loadActionPreviews() {
          return [{
            action_id: "memory.remember",
            status: "proposed" as const,
            proposal_id: "proposal-persona",
            title: "A more careful persona",
            decidable_by_user_id: "user-1",
          }];
        },
      },
    );

    expect(calls).toEqual(["message", "continuity", "event"]);
    expect(completion).toMatchObject({
      schema_version: "chat_turn_completion.v1",
      session_id: "session-1",
      run_id: "run-1",
      ok: true,
      reply: "Hello from the worker.",
      assistant_message: {
        id: "message-assistant-1",
        artifact_refs: ["artifact-1"],
      },
    });
    expect(events).toEqual([
      expect.objectContaining({
        event_type: "chat_completed",
        status: "succeeded",
        metadata_json: {
          session_id: "session-1",
          user_message_id: "message-user-1",
          assistant_message_id: "message-assistant-1",
        },
      }),
    ]);
    expect(persistedMetadata).toMatchObject({
      action_previews: [expect.objectContaining({ proposal_id: "proposal-persona" })],
    });
    expect(completion?.action_previews).toEqual([
      expect.objectContaining({ proposal_id: "proposal-persona" }),
    ]);
  });

  it.each(["succeeded", "degraded"] as const)("writes a direct-chat turn that ended on the runtime's own question as a reply awaiting an answer (%s)", async (status) => {
    let persisted: { content: string; metadata: unknown } | null = null;
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() { return { items: [], total: 0, limit: 1, offset: 0 }; },
        async appendRunEvent() { return {} as never; },
      },
      run({
        status,
        output_json: {
          schema_version: "run_output.v1",
          status,
          summary: "",
          result: { asked_user: { question: "Keep the old parser?", options: ["Yes", "No"] } },
          output_manifest: [],
        },
      }),
      {
        sessions: {
          async addAssistantMessageForRun(_spaceId, _userId, _sessionId, _runId, input) {
            persisted = { content: input.content, metadata: input.metadata ?? null };
            return {
              id: "message-assistant-1", session_id: "session-1", space_id: "space-1", user_id: "user-1",
              role: "assistant", content: input.content, metadata_json: input.metadata ?? null,
              created_at: "2026-07-26T10:00:02.000Z",
            };
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(),
        loadActionPreviews: async () => [],
      },
    );
    expect(completion).toMatchObject({ ok: true, reply: "Keep the old parser?\n\n- Yes\n- No" });
    expect(persisted).toEqual({
      content: "Keep the old parser?\n\n- Yes\n- No",
      metadata: { awaiting_answer: true },
    });
  });

  it("finalizes a Room turn through the Room writer exactly once", async () => {
    const events: RunEventInput[] = [];
    let roomWrites = 0;
    let genericWrites = 0;
    let checkpoints = 0;
    const repository = {
      async listRunEventsPage() {
        return {
          items: events.filter((event) => event.event_type === "chat_completed") as never[],
          total: events.length,
          limit: 1,
          offset: 0,
        };
      },
      async appendRunEvent(input: RunEventInput) {
        events.push(input);
        return {} as never;
      },
    };
    const roomRun = run({
      run_group_id: "group-1",
      model_override_json: {
        execution_mode: "room_conversation.v1",
        chat_turn: {
          schema_version: "chat_turn.v1",
          session_id: "session-1",
          user_id: "user-1",
          user_message_id: "message-user-1",
          agent_id: "agent-1",
          agent_version_id: "version-1",
          project_id: "project-1",
        },
      },
    });
    const deps = {
      sessions: {
        async addAssistantMessageForRun() {
          genericWrites += 1;
          return null;
        },
        async addRoomAgentMessageForRun(input: {
          content: string;
          metadata?: Record<string, unknown> | null;
        }) {
          roomWrites += 1;
          expect(input.metadata).toMatchObject({
            task_group_id: "group-1",
            status: "succeeded",
            artifact_refs: ["artifact-1"],
          });
          expect(input.metadata).not.toHaveProperty("action_previews");
          return {
            id: "room-message-1",
            session_id: "session-1",
            space_id: "space-1",
            user_id: null,
            sender_agent_id: "agent-1",
            role: "assistant",
            content: input.content,
            metadata_json: input.metadata ?? null,
            created_at: "2026-07-26T10:00:02.000Z",
          };
        },
      },
      resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(() => { checkpoints += 1; }),
      async loadActionPreviews() {
        return [{
          action_id: "memory.remember",
          status: "proposed" as const,
          proposal_id: "proposal-private",
          title: "Private persona text",
          decidable_by_user_id: "somebody-else",
        }];
      },
    };

    const firstCompletion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      repository,
      roomRun,
      deps,
    );
    expect(firstCompletion).toMatchObject({
      ok: true,
      assistant_message: { id: "room-message-1" },
    });
    await expect(finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      repository,
      roomRun,
      deps,
    )).resolves.toBeNull();

    expect({ roomWrites, genericWrites, checkpoints }).toEqual({
      roomWrites: 1,
      genericWrites: 0,
      checkpoints: 1,
    });
    expect(firstCompletion?.action_previews).toBeUndefined();
    expect(events).toHaveLength(1);
  });

  it("publishes usable degraded Room output instead of a synthetic failure", async () => {
    const events: RunEventInput[] = [];
    const messages: Array<{ content: string; metadata?: Record<string, unknown> | null }> = [];
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return { items: [], total: 0, limit: 1, offset: 0 };
        },
        async appendRunEvent(input) {
          events.push(input);
          return {} as never;
        },
      },
      run({
        status: "degraded",
        run_group_id: "group-1",
        output_json: {
          schema_version: "run_output.v1",
          status: "succeeded",
          summary: "Here is the complete recommendation.",
          result: {
            managed_tool_calls: [{
              ok: false,
              tool_name: "inquiry.record_conclusion",
              error_code: "system_action_failed",
            }],
          },
          output_manifest: [],
        },
        error_json: {},
        model_override_json: {
          execution_mode: "room_conversation.v1",
          chat_turn: {
            schema_version: "chat_turn.v1",
            session_id: "session-1",
            user_id: "user-1",
            user_message_id: "message-user-1",
            agent_id: "agent-1",
            agent_version_id: "version-1",
            project_id: "project-1",
          },
        },
      }),
      {
        sessions: {
          async addAssistantMessageForRun() {
            return null;
          },
          async addRoomAgentMessageForRun(input) {
            messages.push(input);
            return {
              id: "room-degraded-1",
              session_id: "session-1",
              space_id: "space-1",
              user_id: null,
              sender_agent_id: "agent-1",
              role: "assistant",
              content: input.content,
              metadata_json: input.metadata ?? null,
              created_at: "2026-07-26T10:00:02.000Z",
            };
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(),
        async loadActionPreviews() {
          return [];
        },
      },
    );

    expect(completion).toMatchObject({
      ok: true,
      reply: "Here is the complete recommendation.",
      assistant_message: { id: "room-degraded-1" },
    });
    expect(messages).toEqual([
      expect.objectContaining({
        content: "Here is the complete recommendation.",
        metadata: expect.objectContaining({ status: "degraded" }),
      }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        event_type: "chat_completed",
        status: "succeeded",
        error_code: null,
      }),
    ]);
  });

  it("explains a Room authorization pause without completing the turn", async () => {
    const events: RunEventInput[] = [];
    const messages: Array<{ content: string; metadata?: Record<string, unknown> | null }> = [];
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return { items: [], total: 0, limit: 1, offset: 0 };
        },
        async appendRunEvent(input) {
          events.push(input);
          return {} as never;
        },
      },
      run({
        status: "waiting_for_review",
        run_group_id: "group-1",
        error_json: {
          error_code: "authorization_request_pending",
          error_text: "Access to project files requires approval.",
          authorization_request_id: "authorization-1",
        },
        model_override_json: {
          execution_mode: "room_conversation.v1",
          chat_turn: {
            schema_version: "chat_turn.v1",
            session_id: "session-1",
            user_id: "user-1",
            user_message_id: "message-user-1",
            agent_id: "agent-1",
            agent_version_id: "version-1",
            project_id: "project-1",
          },
        },
      }),
      {
        sessions: {
          async addAssistantMessageForRun() {
            return null;
          },
          async addRoomAgentMessageForRun(input) {
            messages.push(input);
            return {
              id: "room-review-1",
              session_id: "session-1",
              space_id: "space-1",
              user_id: null,
              sender_agent_id: "agent-1",
              role: "assistant",
              content: input.content,
              metadata_json: input.metadata ?? null,
              created_at: "2026-07-26T10:00:02.000Z",
            };
          },
        },
      },
    );

    expect(completion).toBeNull();
    expect(events).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      metadata: {
        status: "waiting_for_review",
        attention_kind: "authorization",
        authorization_request_id: "authorization-1",
      },
    });
    expect(messages[0]?.content).toContain("I need your approval before I can continue.");
    expect(messages[0]?.content).toContain("Access to project files requires approval.");
  });

  it("publishes a visible Room reply when execution fails", async () => {
    const events: RunEventInput[] = [];
    const messages: string[] = [];
    const metadata: unknown[] = [];
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return { items: [], total: 0, limit: 1, offset: 0 };
        },
        async appendRunEvent(input) {
          events.push(input);
          return {} as never;
        },
      },
      run({
        status: "failed",
        run_group_id: "group-1",
        output_json: null,
        error_json: {
          error_code: "run_orchestration_failed",
          error_text: "The conversation context could not be loaded.",
        },
        model_override_json: {
          execution_mode: "room_conversation.v1",
          chat_turn: {
            schema_version: "chat_turn.v1",
            session_id: "session-1",
            user_id: "user-1",
            user_message_id: "message-user-1",
            agent_id: "agent-1",
            agent_version_id: "version-1",
            project_id: "project-1",
          },
        },
      }),
      {
        sessions: {
          async addAssistantMessageForRun() {
            return null;
          },
          async addRoomAgentMessageForRun(input) {
            messages.push(input.content);
            metadata.push(input.metadata);
            return {
              id: "room-failure-1",
              session_id: "session-1",
              space_id: "space-1",
              user_id: null,
              sender_agent_id: "agent-1",
              role: "assistant",
              content: input.content,
              metadata_json: input.metadata ?? null,
              created_at: "2026-07-26T10:00:02.000Z",
            };
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(),
        async loadActionPreviews() {
          return [];
        },
      },
    );

    expect(completion).toMatchObject({
      ok: false,
      error_code: "run_orchestration_failed",
    });
    expect(messages).toEqual([
      "Room task failed (run_orchestration_failed): The conversation context could not be loaded.",
    ]);
    // Readers word the failure themselves from this marker and code.
    expect(metadata).toEqual([expect.objectContaining({ status: "failed", error_code: "run_orchestration_failed", run_notice: "failed" })]);
    expect(MessageMetadataSchema.safeParse(metadata[0]).success).toBe(true);
    expect(events[0]).toMatchObject({ event_type: "chat_completed", status: "failed" });
  });

  it("publishes a failed completion without inserting an assistant message", async () => {
    let messageWrites = 0;
    const events: RunEventInput[] = [];
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return { items: [], total: 0, limit: 1, offset: 0 };
        },
        async appendRunEvent(input) {
          events.push(input);
          return {} as never;
        },
      },
      run({
        status: "failed",
        output_json: null,
        error_json: {
          error_code: "model_provider_required",
          error_text: "No model provider is configured.",
        },
      }),
      {
        sessions: {
          async addAssistantMessageForRun() {
            messageWrites += 1;
            return null;
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(),
        async loadActionPreviews() { return []; },
      },
    );

    expect(messageWrites).toBe(0);
    expect(completion).toMatchObject({
      ok: false,
      error_code: "model_provider_required",
      error: "No model provider is configured.",
      assistant_message: null,
    });
    expect(events[0]).toMatchObject({
      event_type: "chat_completed",
      status: "failed",
      error_code: "model_provider_required",
    });
  });

  it("ignores ordinary Runs and non-terminal chat Runs", async () => {
    let events = 0;
    const repository = {
      async listRunEventsPage() {
        return { items: [], total: 0, limit: 1, offset: 0 };
      },
      async appendRunEvent() {
        events += 1;
        return {} as never;
      },
    };
    const config = loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" });

    await expect(
      finalizeChatTurn(config, repository, run({ model_override_json: {} })),
    ).resolves.toBeNull();
    await expect(
      finalizeChatTurn(config, repository, run({ status: "running" })),
    ).resolves.toBeNull();
    expect(events).toBe(0);
  });

  it("skips all side effects when a completion event already exists", async () => {
    let sideEffects = 0;
    const completion = await finalizeChatTurn(
      loadConfig({ SERVER_DATABASE_URL: "postgresql://unused/test" }),
      {
        async listRunEventsPage() {
          return {
            items: [{ event_type: "chat_completed" }] as never[],
            total: 1,
            limit: 1,
            offset: 0,
          };
        },
        async appendRunEvent() {
          sideEffects += 1;
          return {} as never;
        },
      },
      run(),
      {
        sessions: {
          async addAssistantMessageForRun() {
            sideEffects += 1;
            return null;
          },
        },
        resolveAgentActorId: async (_space: string, agentId: string) => agentId,
        continuity: continuity(() => { sideEffects += 1; }),
      },
    );

    expect(completion).toBeNull();
    expect(sideEffects).toBe(0);
  });
});
