import { describe, expect, it } from "vitest";
import { attentionGroup, CONVERSATION_ACTIVITY_VALUES, strongestActivity, workUnreadPrompt, type AgentAttentionReason, type ConversationActivity } from "@rainver/protocol";
import {
  createAgentWorkResolver, initiallyUnread, isMine, reasonNeedsUser, supersededAgentRuns, type WorkRunFacts,
} from "../src/modules/agentAttention/semantics.js";

import { projectWorks, type WorkProjections } from "../src/modules/agentAttention/readModel.js";
import type { ExtraSubject, OwnActivity, RunFact, StoredRead, TaskFact } from "../src/modules/agentAttention/repository.js";

// Questions, retention, result revisions and the projected retry members are
// protected on their real paths in agentAttentionDb/LineageDb/SnapshotDb tests.
const run = (id: string, facts: Partial<WorkRunFacts> = {}): WorkRunFacts => ({ id, space_id: "space", execution_kind: "agent", ...facts });
const resolveAgentWork = (id: string, rows: readonly WorkRunFacts[]) => createAgentWorkResolver(rows)(id);
const reason: AgentAttentionReason = { kind: "awaiting_answer", message_id: "question", session_id: "session", agent_id: "agent", responsible: { kind: "user", id: "me", display_name: "Me" } };

describe("Agent work source ownership", () => {
  it("keeps Task attempts and their delegated work together, independently of creation provenance or execution Session", () => {
    const rows = [run("creation", { session_id: "conversation" }), run("task", { task_ids: ["task-a"], contract_task_id: "task-a", session_id: "direct" }), run("retry", { task_ids: ["task-a"] }), run("delegate", { parent_run_id: "task", delegation_id: "delegation", session_id: "direct" })];
    expect(resolveAgentWork("creation", rows)).toEqual({ kind: "session", source_id: "conversation" });
    for (const id of ["task", "retry", "delegate"]) expect(resolveAgentWork(id, rows)).toEqual({ kind: "task", source_id: "task-a" });
  });
  it("uses a Plan's source Task without pretending the node is a task_runs row", () => {
    const rows = [run("node", { plan_task_id: "source-task", root_run_id: "coordinator" })];
    expect(resolveAgentWork("node", rows)).toEqual({ kind: "task", source_id: "source-task" });
  });
  it("folds Room waves, serialized recipients and delegates into their exact Conversation, not Agent or Room", () => {
    const rows = [run("first", { group: { id: "wave-1", session_id: "conversation-a" } }), run("second", { group: { id: "wave-1", session_id: "conversation-a" }, parent_run_id: "first" }), run("later", { group: { id: "wave-2", session_id: "conversation-a" } }), run("other", { group: { id: "wave-3", session_id: "conversation-b" } }), run("child", { parent_run_id: "second", delegation_id: "d" })];
    for (const id of ["first", "second", "later", "child"]) expect(resolveAgentWork(id, rows)).toEqual({ kind: "session", source_id: "conversation-a" });
    expect(resolveAgentWork("other", rows)).toEqual({ kind: "session", source_id: "conversation-b" });
  });
  it("represents non-Room groups, standalone Runs, direct sessions and causal continuations", () => {
    const rows = [run("group", { group: { id: "g", session_id: null } }), run("single"), run("direct", { session_id: "s" }), run("continue", { trigger_origin: "continuation", cause_run_id: "single" })];
    expect(rows.map((row) => resolveAgentWork(row.id, rows))).toEqual([{ kind: "agent_group", source_id: "g" }, { kind: "run", source_id: "single" }, { kind: "session", source_id: "s" }, { kind: "run", source_id: "single" }]);
  });
  it("anchors autonomous/workflow siblings at their actual Agent coordinator and excludes ProviderTask-only work", () => {
    const rows = [run("coordinator"), run("provider", { execution_kind: "provider_task" }), run("candidate-a", { parent_run_id: "coordinator", trigger_origin: "autonomous" }), run("candidate-b", { root_run_id: "coordinator", trigger_origin: "job" })];
    expect(resolveAgentWork("provider", rows)).toBeNull();
    for (const id of ["coordinator", "candidate-a", "candidate-b"]) expect(resolveAgentWork(id, rows)).toEqual({ kind: "run", source_id: "coordinator" });
  });
  it("keeps the Run's own identity for ambiguous links, missing ancestry, cycles and cross-Space chains", () => {
    const own = { kind: "run", source_id: "a" };
    expect(resolveAgentWork("a", [run("a", { task_ids: ["one", "two"] })])).toEqual(own);
    expect(resolveAgentWork("a", [run("a", { task_ids: ["one", "two"], contract_task_id: "two" })])).toEqual({ kind: "task", source_id: "two" });
    expect(resolveAgentWork("a", [run("a", { contract_task_id: "missing" })])).toEqual(own);
    expect(resolveAgentWork("a", [run("a", { parent_run_id: "missing" })])).toEqual(own);
    expect(resolveAgentWork("b", [run("a", { parent_run_id: "b" }), run("b", { parent_run_id: "a" })])).toEqual(own);
    expect(resolveAgentWork("a", [run("a", { parent_run_id: "b" }), run("b", { space_id: "other" })])).toEqual(own);
  });
});

describe("Grouping and personal responsibility", () => {
  /** Exactly what the projection passes from its reasons and activity. */
  const group = (viewer: string, reasons: AgentAttentionReason[], activity: ConversationActivity | null, unread = false) => attentionGroup({ activity,
    needs_you: reasons.some(value => reasonNeedsUser(value, viewer)), awaits_other: reasons.some(value => value.kind !== "resource"), unread_prompt: unread });
  it("keeps terminal questions needs_you and another person's decision waiting", () => {
    expect(group("me", [reason], null)).toBe("needs_you");
    expect(group("me", [reason], "executing")).toBe("needs_you");
    expect(group("other", [reason], null, true)).toBe("waiting");
    expect(group("me", [], "waiting")).toBe("waiting");
    expect(group("me", [], null, true)).toBe("recently_finished");
    expect(group("me", [], "executing")).toBe("working");
    // One queued sibling must not conceal another member still executing.
    expect(group("me", [], strongestActivity(["waiting", "executing"]))).toBe("working");
    expect(group("me", [], null)).toBe("idle");
  });
  it("puts every activity in one group, so a row's mark and its heading cannot disagree", () => {
    expect(CONVERSATION_ACTIVITY_VALUES.map(activity => [activity, group("me", [], activity, true)])).toEqual([
      ["executing", "working"], ["cancelling", "working"], ["merging", "working"],
      ["waiting", "waiting"], ["queued", "waiting"], ["awaiting_person", "waiting"], ["active", "working"]]);
  });
  it("never makes a resource wait a personal decision for any viewer", () => {
    const resource: AgentAttentionReason = { kind: "resource", run_id: "run", code: "workspace", dependency_run_ids: [] };
    for (const viewer_user_id of ["me", "other", "administrator"]) {
      expect(group(viewer_user_id, [resource], "waiting")).toBe("waiting");
      expect(isMine({ viewer_user_id, reasons: [resource], owner_user_ids: [], instructed_by_user_ids: [], responsible: { kind: null, id: null } })).toBe(false);
    }
  });
  it("requires personal facts, rather than general visibility or approval capability, for mine", () => {
    const facts = { viewer_user_id: "me", owner_user_ids: [], instructed_by_user_ids: [], responsible: { kind: null, id: null }, reasons: [] };
    expect(isMine(facts)).toBe(false);
    expect(isMine({ ...facts, owner_user_ids: ["me"] })).toBe(true);
    expect(isMine({ ...facts, instructed_by_user_ids: ["me"] })).toBe(true);
    expect(isMine({ ...facts, reasons: [reason] })).toBe(true);
    expect(isMine({ ...facts, responsible: { kind: "agent", id: "my-agent" } })).toBe(false);
  });
});

describe("Initial reading baseline", () => {
  const now = "2026-10-21T12:00:00Z";
  it("suppresses old history, includes recent results and preserves old active/open work", () => {
    const facts = { result_at: "2026-10-20T11:59:59Z", baseline_at: now, active: false, open_reason: false };
    expect(initiallyUnread(facts)).toBe(false);
    expect(initiallyUnread({ ...facts, active: true })).toBe(true);
    expect(initiallyUnread({ ...facts, open_reason: true })).toBe(true);
    expect(initiallyUnread({ ...facts, result_at: "2026-10-20T12:00:00Z" })).toBe(true);
    expect(initiallyUnread({ ...facts, result_at: "2026-10-22T12:00:00Z" })).toBe(true);
  });
  it("includes exactly baseline minus 24 hours, but not the preceding millisecond", () => {
    const facts = { baseline_at: now, active: false, open_reason: false };
    expect(initiallyUnread({ ...facts, result_at: "2026-10-20T12:00:00.000Z" })).toBe(true);
    expect(initiallyUnread({ ...facts, result_at: "2026-10-20T11:59:59.999Z" })).toBe(false);
  });
});

describe("Retry supersession", () => {
  const retryRun = (id: string, changes: Partial<WorkRunFacts> & { retry_superseded?: boolean } = {}) => ({ ...run(id, { session_id: "session" }), retry_superseded: false, ...changes });
  const superseded = (rows: ReturnType<typeof retryRun>[]) => [...supersededAgentRuns(rows, createAgentWorkResolver(rows))].sort();
  it("keeps an explicit Room supersession and replaces each predecessor of a direct-chat retry chain", () => {
    expect(superseded([retryRun("old", { retry_superseded: true }), retryRun("new")])).toEqual(["old"]);
    expect(superseded([retryRun("old"), retryRun("retry", { retry_of_run_id: "old" }), retryRun("latest", { retry_of_run_id: "retry" })])).toEqual(["old", "retry"]);
  });
  it("replaces nothing through missing, cyclic, cross-Space or differently owned chains", () => {
    expect(superseded([retryRun("new", { retry_of_run_id: "missing" })])).toEqual([]);
    expect(superseded([retryRun("a", { retry_of_run_id: "b" }), retryRun("b", { retry_of_run_id: "a" })])).toEqual([]);
    expect(superseded([retryRun("old"), retryRun("new", { retry_of_run_id: "old", space_id: "other" })])).toEqual([]);
    expect(superseded([retryRun("old"), retryRun("new", { retry_of_run_id: "old", session_id: "other" })])).toEqual([]);
  });
});

const memberRun: RunFact = {
  id: "run-b", space_id: "space", execution_kind: "agent", agent_id: "agent",
  session_id: "session", session_title: "Session", session_readable: true,
  automation_id: null, workflow_execution_id: null, autonomy_tick_id: null,
  autonomy_candidate_id: null, contract_source: null, status: "waiting_for_review",
  owner_user_id: "viewer", instructed_by_user_id: null, project_id: null,
  room_id: null, group_title: null, access_level: "full",
  created_at: "2026-11-28T09:00:00Z", started_at: null, ended_at: null,
  attempt_id: null, result_at: null, retry_superseded: false, retry_of_run_id: null,
  run_role: "execution", task_run_role: null, task_role: null, plan_id: null,
  plan_node_id: null, authorization_request_id: null, authorization_pending: false,
  supervisor_review: true, message_id: null, message_revision: null, message_at: null,
  question_open: false, question_user_id: null, wait_quota: false, wait_turn: false,
  wait_scope: null, dependency_run_ids: [], chat_completed: null, is_chat_turn: false,
  pending_delegations: false, superseded_by_delegation_continuation: false,
};

it("projects the latest activity and preserves reason order across member Runs", () => {
  const run = memberRun;

  const items = projectWorks({
    userId: "viewer", baseline: "2026-11-28T00:00:00Z", tasks: [], reads: [], extras: [],
    runs: [run, { ...run, id: "run-a", ended_at: "2026-11-28 12:00:00.123456+02" }],
  });

  expect(items).toHaveLength(1);
  expect(items[0]?.last_activity_at).toBe("2026-11-28T10:00:00.123Z");
  expect(items[0]?.reasons).toMatchObject([
    { kind: "run_decision", run_id: "run-a" },
    { kind: "run_decision", run_id: "run-b" },
  ]);
});

it("keeps a work's object only while a fresh projection would equal it, and calls a conversation unread only for what one shows, whatever changes around it", () => {
  // mulberry32, so that a failing step can be replayed.
  let seed = 7;
  const next = (n: number) => { let t = seed += 0x6d2b79f5; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) % n; };
  const pick = <T>(values: readonly T[]) => values[next(values.length)]!;
  const ids = Array.from({ length: 12 }, (_, i) => `run-${i}`), sessions = ["s1", "s2", "s3", "s4", null], tasks = ["t1", "t2"];
  const at = () => `2026-11-28T${10 + next(10)}:00:00.000Z`;
  const someRun = () => pick([null, null, ...ids]);
  const responsible = () => ({ kind: "user" as const, id: pick(["viewer", "other"]), display_name: null });
  const changes: (() => Partial<RunFact>)[] = [
    () => ({ status: pick(["queued", "running", "succeeded", "failed", "waiting_for_review", "waiting_for_dependency"]) }),
    () => ({ ended_at: at(), attempt_id: "attempt", result_at: at() }), () => ({ session_id: pick(sessions) }), () => ({ session_id: "s4", retry_of_run_id: someRun() }),
    () => ({ parent_run_id: someRun(), root_run_id: someRun(), trigger_origin: pick(["manual", "job", "delegation", "continuation"]) }),
    () => ({ cause_run_id: someRun() }), () => ({ delegation_id: pick([null, "delegation"]) }), () => ({ retry_of_run_id: someRun() }),
    () => ({ retry_superseded: next(3) === 0 }), () => ({ routine_background: next(2) === 0 }), () => ({ domain_background: next(2) === 0 }), () => ({ in_transcript: next(2) === 0 }),
    () => ({ message_id: pick([null, "answer"]), message_revision: pick(["1", "2"]), message_at: at(), question_open: next(2) === 0, question_user_id: "viewer" }),
    () => ({ task_ids: pick([[], ["t1"], ["t2"]]) }), () => ({ contract_source: pick([null, { kind: "task", id: "t1" }, { kind: "delegation", id: "d" }]) }),
    () => ({ access_level: pick(["full", "summary"]) }), () => ({ owner_user_id: pick(["viewer", "other"]) }), () => ({ session_title: pick(["One", "Two"]) }),
    () => ({ wait_quota: next(2) === 0, dependency_run_ids: pick([[], ["run-1"]]) }), () => ({ pending_delegations: next(2) === 0 }),
  ];
  const vary = (run: RunFact): RunFact => {
    const varied = { ...run, ...pick(changes)() };
    // Nobody can read s4: its Runs fall apart into works of their own, still linked by their retries.
    return { ...varied, session_readable: varied.session_id !== "s4", message_id: varied.message_id && `answer-${run.id}` };
  };
  // Mostly a finished Run of its own Session with a few oddities: piling up changes would fold everything into one work.
  const newRun = (id: string) => {
    let run: RunFact = { ...memberRun, id, status: "succeeded", attempt_id: "attempt", ended_at: at(), result_at: at(), session_id: pick(sessions), in_transcript: next(4) > 0 };
    for (let left = next(4); left > 0; left--) run = vary(run);
    return run;
  };
  let runs = ids.map(newRun);
  const newTask = (id: string): TaskFact => ({ id, space_id: "space", project_id: null, title: pick(["A", "B"]), status: pick(["ready", "review"]) as TaskFact["status"], completed_at: null, updated_at: at(),
    source_run_id: someRun(), responsible_user_id: pick(["viewer", null]), responsible_agent_id: null, access_level: "full" });
  let facts = { tasks: tasks.map(newTask), reads: [] as StoredRead[], extras: [] as ExtraSubject[], activity: [] as OwnActivity[], integrations: new Map() };
  const fixed = { userId: "viewer", baseline: "2026-11-28T00:00:00Z", currentList: true };
  let previous: WorkProjections | undefined;
  let kept = 0, changed = 0, prompted = 0;
  for (let step = 0; step < 3_000; step++) {
    const target = pick(ids);
    switch (next(9)) {
      case 0: runs = runs.some(run => run.id === target) ? runs.filter(run => run.id !== target) : [...runs, newRun(target)].sort((a, b) => a.id < b.id ? -1 : 1); break;
      case 1: facts = { ...facts, tasks: tasks.filter(() => next(4) > 0).map(newTask) }; break;
      case 2: {
        const work = pick([...previous!.values()].flatMap(entry => entry.item?.read_states.length ? [entry.item] : []).concat([null as never]));
        const subject = work && pick(work.read_states).subject;
        facts = { ...facts, reads: !subject ? [] : [...facts.reads.filter(() => next(3) > 0), { space_id: "space", work_kind: work.identity.kind, work_source_id: work.identity.source_id,
          read_subject_kind: subject.kind, read_subject_id: (subject as { run_id?: string; message_id?: string }).message_id ?? (subject as { run_id: string }).run_id,
          last_read_revision_json: subject, read_at: at(), manual_unread: next(3) === 0, state_version: 1, updated_at: at() }] };
        break;
      }
      case 3: facts = { ...facts, activity: next(2) ? [{ space_id: "space", session_id: "s1", at: at() }] : [] }; break;
      case 4: facts = { ...facts, integrations: next(2) ? new Map([["space:s2", { status: "integrated", at: at(), active: next(2) === 0 }]]) : new Map() }; break;
      case 5: {
        const [run_id, task_id] = next(2) ? [target, null] : [null, "t1"];
        facts = { ...facts, extras: next(3) ? [{ run_id, task_id, space_id: "space", at: at(), subject: { kind: "proposal", schema_version: 1, proposal_id: "p", revision: "1" },
          reason: { kind: "proposal", proposal_id: "p", responsible: responsible() } }] : [] };
        break;
      }
      default: runs = runs.map(run => run.id === target ? (next(2) ? vary(run) : newRun(target)) : run);
    }
    const next_ = new Map() as WorkProjections;
    const works = projectWorks({ ...fixed, ...facts, runs, memo: { previous, next: next_ } });
    expect(works, `step ${step}`).toEqual(projectWorks({ ...fixed, ...facts, runs }));
    for (const item of works) {
      // Opening a conversation reads what its transcript shows, and only that can count as unread there.
      const readThere = item.read_states.filter(state => state.unread && state.conversation_session_id).map(({ subject }) => runs.find(run => run.id === ("run_id" in subject ? subject.run_id : (subject as { message_id: string }).message_id.slice("answer-".length)))!);
      expect(readThere.every(run => run.in_transcript && run.session_readable), `step ${step}`).toBe(true);
      const { own, other } = workUnreadPrompt(item);
      if (item.identity.kind !== "session" || !own && !other) continue;
      expect(readThere, `step ${step}`).not.toEqual([]);
      prompted++;
    }
    for (const [key, { item }] of next_) if (item && item === previous?.get(key)?.item) kept++; else changed++;
    previous = next_;
  }
  expect(kept).toBeGreaterThan(changed);
  expect(prompted).toBeGreaterThan(100);
});
