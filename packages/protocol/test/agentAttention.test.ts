import { describe, expect, it } from "vitest";
import { ATTENTION_OUTLINE_LIMIT, CONVERSATION_STATUS_BATCH, CONVERSATION_UNREAD_STATES, ConversationStatusPageSchema, ConversationStatusSchema, namedConversations, AgentAttentionOperationSchema, AgentAttentionPageSchema, AgentAttentionQuerySchema, AgentAttentionReadRequestSchema, AgentAttentionReasonSchema, AgentAttentionRunSchema, AgentAttentionViewResultSchema, AgentWorkIdentitySchema, AgentWorkItemSchema, attentionGroup, isRetainedWork, workPromptsUnread, workUnreadPrompt, type AgentAttentionReadState, type AgentWorkItem } from "../src/agentAttention.js";
import { CONVERSATION_ACTIVITY_VALUES, promptsUnread } from "../src/conversationActivity.js";
import { RUN_STATUS_VALUES, RunContractSourceKindSchema } from "../src/runOrchestration.js";
import { AgentRunGroupMemberRoleSchema } from "../src/agentGroupRuns.js";
import { RunDTOSchema } from "../src/schemas.js";
import { TASK_STATUSES, TaskMergeBlockedOutcomeSchema, TaskMergeOutcomeSchema } from "../src/projectWork.js";
import { RunResourceWaitCodeSchema } from "../src/turnParts.js";

const run = {
  run_id: "run", agent_id: "agent", status: "succeeded", turn_state: "done", blocked_on: null,
  trigger_origin: "autonomous", parent_run_id: "coordinator", root_run_id: "coordinator", cause_run_id: null,
  run_group_id: null, delegation_id: null, session_id: null, room_id: null, task_role: null, task_run_role: null,
  run_role: "execution", plan_id: null, plan_node_id: null, workflow_execution_id: null,
  contract_source: { kind: "automation", id: "automation" }, automation_id: "automation", autonomy_tick_id: "tick", autonomy_candidate_id: "candidate",
  owner_user_id: "user", instructed_by_user_id: "user", ended_at: "2026-10-21T12:00:00Z",
  retry_of_run_id: null, retry_superseded: false,
};
const subject = { kind: "run_result", schema_version: 1, run_id: "run", attempt_id: "attempt", revision: "terminal-1" };
const item = {
  identity: { kind: "run", source_id: "coordinator" }, work_key: "opaque-work", space_id: "space", project_id: null,
  title: "Autonomous work", access_level: "full", group: "recently_finished", mine: true,
  source_run_id: null,
  responsible: { kind: "user", id: "user", display_name: "User" },
  task_status: null,  task_completed_at: null, runs: [run], reasons: [],
  read_states: [{ subject, unread: true, manual_unread: false, read_at: null, state_version: 0 }],
  unread: true, last_activity_at: "2026-10-21T12:00:00Z", visible_run_count: 1, runs_next_cursor: null, operations: [],
};

describe("Agent attention contracts", () => {
  it("represents every stable source without requiring a Project or a replyable Session", () => {
    for (const kind of ["task", "session", "agent_group", "run"]) {
      expect(AgentWorkItemSchema.parse({ ...item, identity: { kind, source_id: "source" } }).identity.kind).toBe(kind);
    }
    expect(AgentWorkIdentitySchema.safeParse({ kind: "agent", source_id: "agent" }).success).toBe(false);
  });
  it("reuses the complete Run vocabulary while keeping Turn and Task axes independent", () => {
    for (const status of RUN_STATUS_VALUES) expect(AgentAttentionRunSchema.parse({ ...run, status }).status).toBe(status);
    const reason = { kind: "awaiting_answer", message_id: "question", session_id: "session", agent_id: "agent", responsible: { kind: "user", id: "user", display_name: "User" } };
    expect(AgentWorkItemSchema.parse({ ...item, group: "needs_you", reasons: [reason], task_status: "waiting_for_review" }).runs[0]?.status).toBe("succeeded");
  });
  it("rejects body/credential leakage and unbounded summaries", () => {
    for (const extra of [{ prompt: "private" }, { output_json: {} }, { api_key: "secret" }]) {
      expect(AgentAttentionRunSchema.safeParse({ ...run, ...extra }).success).toBe(false);
    }
    expect(AgentWorkItemSchema.safeParse({ ...item, runs: Array(101).fill(run) }).success).toBe(false);
    expect(AgentWorkItemSchema.safeParse({ ...item, title: "x".repeat(501) }).success).toBe(false);
  });
  it("accepts bounded display metadata without requiring it from older snapshots", () => {
    expect(AgentAttentionRunSchema.parse(run)).not.toHaveProperty('agent_name');
    const metadata = { agent_name: 'Builder', runtime_key: 'codex', started_at: '2026-10-21T11:00:00Z' };
    expect(AgentAttentionRunSchema.parse({ ...run, ...metadata })).toMatchObject(metadata);
    for (const invalid of [{ agent_name: 'x'.repeat(501) }, { runtime_key: 'x'.repeat(65) }, { started_at: 42 }]) {
      expect(AgentAttentionRunSchema.safeParse({ ...run, ...invalid }).success).toBe(false);
    }
  });
  it("uses bounded server cursors and permits history without an optional time window", () => {
    expect(AgentAttentionQuerySchema.parse({})).toEqual({ scope: "mine", view: "current", limit: 50 });
    expect(AgentAttentionQuerySchema.parse({ view: "history" })).toEqual({ scope: "mine", view: "history", limit: 50 });
    expect(AgentAttentionQuerySchema.parse({ scope: "all_visible", limit: "100", view: "history", since: "2026-10-20T00:00:00Z", until: "2026-10-21T00:00:00Z" }).limit).toBe(100);
    for (const query of [{ limit: 101 }, { limit: 0 }, { cursor: "" }, { user_id: "other" }, { since: "2026-10-20T00:00:00Z" }, { view: "history", since: "bad" }, { view: "history", since: "2026-10-21T00:00:00Z", until: "2026-10-20T00:00:00Z" }]) expect(AgentAttentionQuerySchema.safeParse(query).success).toBe(false);
  });
  it("reuses authoritative Run, group-member and contract-source vocabularies", () => {
    for (const run_role of RunDTOSchema.shape.run_role.options) expect(AgentAttentionRunSchema.parse({ ...run, run_role }).run_role).toBe(run_role);
    for (const task_role of AgentRunGroupMemberRoleSchema.options) expect(AgentAttentionRunSchema.parse({ ...run, task_role }).task_role).toBe(task_role);
    for (const kind of RunContractSourceKindSchema.options) expect(AgentAttentionRunSchema.parse({ ...run, contract_source: { kind, id: null } }).contract_source?.kind).toBe(kind);
    for (const changes of [{ run_role: "worker" }, { task_role: "primary" }, { contract_source: { kind: "invented", id: "source" } }]) expect(AgentAttentionRunSchema.safeParse({ ...run, ...changes }).success).toBe(false);
    expect(AgentAttentionRunSchema.parse({ ...run, task_role: "worker", task_run_role: "planning" }).task_run_role).toBe("planning");
  });
  it("accepts only owning resource wait codes and Task statuses", () => {
    for (const code of RunResourceWaitCodeSchema.options) expect(AgentAttentionReasonSchema.parse({ kind: "resource", run_id: "run", code, dependency_run_ids: [] }).kind).toBe("resource");
    expect(AgentAttentionReasonSchema.safeParse({ kind: "resource", run_id: "run", code: "please approve", dependency_run_ids: [] }).success).toBe(false);
    const task = { kind: "task", task_id: "task", responsible: item.responsible };
    for (const status of TASK_STATUSES) expect(AgentAttentionReasonSchema.parse({ ...task, status }).kind).toBe("task");
    expect(AgentAttentionReasonSchema.safeParse({ ...task, status: "pending" }).success).toBe(false);
  });
  it("accepts exactly the four blocked Task merge outcomes, never success or a deduplication key", () => {
    const reason = { kind: "task_merge", task_id: "task", merge_id: "merge", responsible: item.responsible };
    const blocked = ["waiting_local_changes", "conflict", "verification_failed", "failed"];
    expect(TaskMergeBlockedOutcomeSchema.options).toEqual(blocked);
    expect(TaskMergeOutcomeSchema.parse("merged")).toBe("merged");
    for (const code of blocked) {
      expect(AgentAttentionReasonSchema.parse({ ...reason, code })).toEqual({ ...reason, code });
    }
    for (const code of ["merged", "arbitrary", "conflict:0123456789abcdef"]) {
      expect(AgentAttentionReasonSchema.safeParse({ ...reason, code }).success).toBe(false);
    }
  });
  it.each([
    { kind: "open_session", space_id: "space", session_id: "session", room_id: null, agent_id: "agent" },
    { kind: "open_task", space_id: "space", task_id: "task" },
    { kind: "stop_run", space_id: "space", run_id: "run" },
    { kind: "resume_run", space_id: "space", run_id: "run" },
    { kind: "authorization", space_id: "space", authorization_request_id: "request" },
    { kind: "run_decision", space_id: "space", run_id: "run" },
    { kind: "proposal", space_id: "space", proposal_id: "proposal" },
  ])("accepts $kind locators and rejects additional operation fields", (operation) => {
    expect(AgentAttentionOperationSchema.parse(operation)).toEqual(operation);
    expect(AgentAttentionOperationSchema.safeParse({ ...operation, command: "arbitrary" }).success).toBe(false);
  });
  it("keeps counts independent of the current page and validates nonnegative counts", () => {
    const page = { items: [item], next_cursor: "server-cursor", as_of: "2026-10-21T12:00:00Z", counts: { needs_you: 200, recently_finished: 20, working: 100, waiting: 3, idle: 1 } };
    expect(AgentAttentionPageSchema.parse(page).counts.needs_you).toBe(200);
    expect(AgentAttentionPageSchema.safeParse({ ...page, counts: { ...page.counts, idle: -1 } }).success).toBe(false);
  });
  it("acknowledges one displayed subject with concurrency control, never arbitrary user identity or event ordering", () => {
    const request = { identity: item.identity, space_id: "space", subject, state_version: 3, action: "read" };
    expect(AgentAttentionReadRequestSchema.parse(request).state_version).toBe(3);
    for (const change of [{ user_id: "other" }, { state_version: -1 }, { subject: { ...subject, event_index: 999 } }, { subject: { ...subject, schema_version: 2 } }]) expect(AgentAttentionReadRequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
  });
  it("returns bounded content-free versions from a view report for a subsequent explicit reading decision", () => {
    const state = { subject: { kind: "message", schema_version: 1, message_id: "message", revision: "message-rev" },
      unread: false, manual_unread: false, read_at: "2026-10-21T12:00:00Z", state_version: 3 };
    expect(AgentAttentionViewResultSchema.parse({ read_count: 1, read_states: [state] }).read_states).toEqual([state]);
    for (const read_states of [[{ ...state, content: "private" }], [{ ...state, state_version: -1 }], Array(201).fill(state)]) {
      expect(AgentAttentionViewResultSchema.safeParse({ read_count: read_states.length, read_states }).success).toBe(false);
    }
  });
});

describe("what an answer says of conversations", () => {
  const at = "2026-10-21T12:00:00Z";
  const page = { items: [item], next_cursor: null, as_of: at, counts: { needs_you: 0, recently_finished: 1, working: 0, waiting: 0, idle: 0 } };
  const status = { space_id: "space", session_id: "chat", activity: null, needs_you: false, unread: true };
  const reply = { subject: { kind: "message", schema_version: 1, message_id: "message", revision: "r" }, unread: true, manual_unread: false, read_at: null, state_version: 0, conversation_session_id: "chat" };

  it("speaks for each work's own conversation and every other one it has unread, active or waiting for a person, once", () => {
    const parse = (change: object) => AgentWorkItemSchema.parse({ ...item, ...change });
    const responsible = { kind: "user", id: "user", display_name: "User" };
    const task = parse({ identity: { kind: "task", source_id: "task" }, unread_session_ids: ["replied", "both"], active_session_ids: ["both", "active"], runs: [{ ...run, session_id: "decided" }, { ...run, run_id: "quiet", session_id: "quiet" }],
      reasons: [{ kind: "awaiting_answer", message_id: "question", session_id: "asked", agent_id: "agent", responsible }, { kind: "run_decision", run_id: "run", responsible }] });
    const names = (...items: AgentWorkItem[]) => namedConversations(items).map(entry => `${entry.space_id}:${entry.session_id}`).sort();
    expect(names(task)).toEqual(["space:active", "space:asked", "space:both", "space:decided", "space:replied"]);
    // Its own conversation, also when nothing goes on there; the same id in another Space is another conversation.
    const own = (space_id: string) => parse({ identity: { kind: "session", source_id: "replied" }, space_id, runs: [], read_states: [], unread: false });
    expect(names(task, own("space"), own("elsewhere"))).toEqual(["elsewhere:replied", "space:active", "space:asked", "space:both", "space:decided", "space:replied"]);
    // A server released before these facts leaves only what is named otherwise.
    expect(names(parse({}))).toEqual([]);
  });

  it("dates every kind of answer, and leaves out what a server released earlier does not know", () => {
    expect(ConversationStatusPageSchema.parse({ as_of: at, items: [status] }).items[0]).not.toHaveProperty("unread_states");
    expect(ConversationStatusPageSchema.safeParse({ items: [status] }).success).toBe(false);
    expect(AgentAttentionPageSchema.parse(page)).not.toHaveProperty("conversations");
    expect(AgentAttentionPageSchema.parse({ ...page, conversations: [status] }).conversations).toEqual([status]);
    expect(AgentAttentionPageSchema.safeParse({ ...page, conversations: [{ ...status, title: "private" }] }).success).toBe(false);
  });

  it("lets a list name the state it shows and that state's total, and tells a server that does not say them apart", () => {
    const state = { version: "state", unread_count: 3 };
    expect(AgentAttentionPageSchema.parse({ ...page, ...state })).toEqual({ ...page, ...state });
    for (const name of Object.keys(state)) expect(AgentAttentionPageSchema.parse(page)).not.toHaveProperty(name);
    for (const change of [{ unread_count: -1 }, { unread_count: 1.5 }, { version: "x".repeat(257) }]) {
      expect(AgentAttentionPageSchema.safeParse({ ...page, ...state, ...change }).success, JSON.stringify(change).slice(0, 40)).toBe(false);
    }
  });

  it("names a bounded number of unread versions, or with none that it cannot name them all", () => {
    for (const count of [0, 1, CONVERSATION_UNREAD_STATES]) expect(ConversationStatusSchema.parse({ ...status, unread_states: Array(count).fill(reply) }).unread_states).toHaveLength(count);
    expect(ConversationStatusSchema.safeParse({ ...status, unread_states: Array(CONVERSATION_UNREAD_STATES + 1).fill(reply) }).success).toBe(false);
    expect(ConversationStatusSchema.safeParse({ ...status, unread_states: [{ ...reply, content: "private" }] }).success).toBe(false);
  });

  it("bounds a page and a status read", () => {
    const works = (count: number) => AgentAttentionPageSchema.safeParse({ ...page, items: Array(count).fill({ ...item, runs: [], read_states: [] }) }).success;
    expect([works(ATTENTION_OUTLINE_LIMIT), works(ATTENTION_OUTLINE_LIMIT + 1)]).toEqual([true, false]);
    const statuses = (count: number) => ConversationStatusPageSchema.safeParse({ as_of: at, items: Array(count).fill(status) }).success;
    expect([statuses(CONVERSATION_STATUS_BATCH), statuses(CONVERSATION_STATUS_BATCH + 1)]).toEqual([true, false]);
  });
});

// Stream transport sequence is deliberately unrelated to source revisions.
it('bounds attention delivery frames and rejects content-bearing notice metadata', async () => {
  const { AgentAttentionStreamFrameSchema } = await import('../src/agentAttention.js');
  const frame = { type: 'attention.denied', seq: 1, version: '', page: null, unread_count: 0, notices: [] };
  expect(AgentAttentionStreamFrameSchema.safeParse(frame).success).toBe(true);
  const counts = { needs_you: 1, recently_finished: 2, working: 3, waiting: 4, idle: 5 };
  expect(AgentAttentionStreamFrameSchema.parse({ ...frame, type: 'attention.invalidation', counts }).counts).toEqual(counts);
  expect(AgentAttentionStreamFrameSchema.safeParse({ ...frame, counts: { ...counts, working: -1 } }).success).toBe(false);
  expect(AgentAttentionStreamFrameSchema.safeParse({ ...frame, seq: 0 }).success).toBe(false);
  expect(AgentAttentionStreamFrameSchema.safeParse({ ...frame, notices: [{ key: 'revision', work_key: 'work', kind: 'failed', prompt: 'private' }] }).success).toBe(false);
});

describe("when unread is prompted", () => {
  const read = (kind: "message" | "proposal", id: string, session?: string): AgentAttentionReadState => ({
    subject: kind === "message" ? { kind, schema_version: 1, message_id: id, revision: "r" } : { kind, schema_version: 1, proposal_id: id, revision: "r" },
    unread: true, manual_unread: false, read_at: null, state_version: 0, ...(session ? { conversation_session_id: session } : {}) });
  const work = (change: Partial<AgentWorkItem> = {}): AgentWorkItem => ({ ...AgentWorkItemSchema.parse(item), identity: { kind: "session", source_id: "own" }, activity: null,
    unread: true, unread_session_ids: ["own"], active_session_ids: [], read_states: [read("message", "m", "own")], ...change });
  const task = (change: Partial<AgentWorkItem> = {}) => work({ identity: { kind: "task", source_id: "task" }, ...change });

  it("waits for every activity, and never invents unread", () => {
    expect(promptsUnread({ activity: null, unread: true })).toBe(true);
    for (const activity of CONVERSATION_ACTIVITY_VALUES) {
      expect(promptsUnread({ activity, unread: true }), activity).toBe(false);
      expect(workPromptsUnread(work({ activity, active_session_ids: ["own"] })), activity).toBe(false);
    }
    expect(promptsUnread({ activity: null, unread: false })).toBe(false);
    expect(workPromptsUnread(work({ unread: false }))).toBe(false);
  });

  it.each([
    ["a reply in its own conversation", work(), { own: true, other: false }],
    ["a reply in another conversation while its own goes on", work({ activity: "executing", active_session_ids: ["own"], unread_session_ids: ["there"], read_states: [read("message", "m", "there")] }), { own: false, other: true }],
    ["a reply in another conversation that goes on", work({ active_session_ids: ["there"], unread_session_ids: ["there"], read_states: [read("message", "m", "there")] }), { own: false, other: false }],
    ["what opening a conversation cannot read, such as somebody else's decision", work({ unread_session_ids: [], read_states: [read("proposal", "p")] }), { own: false, other: false }],
    ["the same on a later child page", work({ unread_session_ids: [], read_states: [], runs_next_cursor: "more" }), { own: false, other: false }],
    ["somebody else's decision in a Task, whose page shows it", task({ unread_session_ids: [], read_states: [read("proposal", "p")] }), { own: true, other: false }],
    ["somebody else's decision in a Task while Agents go on", task({ activity: "waiting", unread_session_ids: [], read_states: [read("proposal", "p")] }), { own: false, other: false }],
    ["the viewer's decision in a Task, which has its own badge", task({ group: "needs_you", unread_session_ids: [], read_states: [read("proposal", "p")] }), { own: false, other: false }],
    ["a reply beside the viewer's decision", work({ group: "needs_you", read_states: [read("proposal", "p"), read("message", "m", "own")] }), { own: true, other: false }],
    ["a Task's reply in a conversation that has ended", task(), { own: true, other: false }],
    ["a Task's reply in a conversation another work keeps going", task({ active_session_ids: ["own"] }), { own: false, other: false }],
    ["a Task still running elsewhere than its unread reply", task({ activity: "executing", active_session_ids: ["there"] }), { own: true, other: false }],
    ["a reply on a later child page", work({ read_states: [], runs_next_cursor: "more" }), { own: true, other: false }],
    ["a reply on a later child page while Agents go on", work({ activity: "queued", active_session_ids: ["own"], read_states: [], runs_next_cursor: "more" }), { own: false, other: false }],
  ])("decides %s", (_name, value, expected) => expect(workUnreadPrompt(value)).toEqual(expected));

  it("prefers what the reader knows about a conversation to the page", () => {
    expect(workPromptsUnread(work(), () => ({ activity: "executing" }))).toBe(false);
    expect(workPromptsUnread(work(), () => ({ unread: false }))).toBe(false);
    expect(workPromptsUnread(work({ activity: "executing", active_session_ids: ["own"] }), () => ({ activity: null, unread: true }))).toBe(true);
    expect(workPromptsUnread(work(), () => ({}))).toBe(true);
  });

  it("reads a server released before the facts it needs by the work's own Runs", () => {
    const { activity: _activity, active_session_ids: _active, unread_session_ids: _unread, ...old } = work({ read_states: [{ ...read("message", "m") }] });
    expect(workPromptsUnread(old)).toBe(true);
    // The reply names no conversation: it is the work's own, so reading that one here ends it.
    expect(workPromptsUnread(old, id => id === "own" ? { unread: false } : undefined)).toBe(false);
    expect(workPromptsUnread({ ...old, runs: old.runs.map(entry => ({ ...entry, status: "running" as const })) })).toBe(false);
  });
});

describe("the group a work is in", () => {
  const group = (facts: Partial<Parameters<typeof attentionGroup>[0]>) => attentionGroup({ activity: null, needs_you: false, awaits_other: false, unread_prompt: false, ...facts });
  it("puts each activity in one group whatever is unread, and only prompted unread under Recently finished", () => {
    const groups = Object.fromEntries(CONVERSATION_ACTIVITY_VALUES.map(activity => [activity, group({ activity, unread_prompt: true, awaits_other: true })]));
    expect(groups).toEqual({ executing: "working", cancelling: "working", merging: "working", active: "working", waiting: "waiting", queued: "waiting", awaiting_person: "waiting" });
    expect(group({ needs_you: true, activity: "executing", unread_prompt: true })).toBe("needs_you");
    expect(group({ awaits_other: true, unread_prompt: true })).toBe("waiting");
    expect([group({ unread_prompt: true }), group({})]).toEqual(["recently_finished", "idle"]);
  });
  it("retains real unread and unfinished work however old, a day of ended work, and no read lone Run", () => {
    const now = "2026-10-21T12:00:00Z", at = (last_activity_at: string, change = {}) => isRetainedWork({ identity: { kind: "task", source_id: "t" }, group: "idle", unread: false, last_activity_at, ...change }, now);
    expect(at("2026-10-20T12:00:00Z")).toBe(true);
    expect(at("2026-10-20T11:59:59.999Z")).toBe(false);
    expect(at("2025-01-01T00:00:00Z", { unread: true })).toBe(true);
    expect(at("2025-01-01T00:00:00Z", { group: "waiting" })).toBe(true);
    expect(at(now, { identity: { kind: "run", source_id: "r" } })).toBe(false);
  });
});
