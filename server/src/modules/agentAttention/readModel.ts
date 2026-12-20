import { integrationSessionKey, type ConversationIntegrationSummary } from "../projectFolders/workspaceIntegrationSummary.js";
import { HttpError } from "../routeUtils/common.js";
import { isDeepStrictEqual } from "node:util";
import type { AgentAttentionReadState, AgentAttentionRevision, AgentAttentionReason, AgentWorkItem, AgentAttentionRun } from "@rainver/protocol";
import { responsibleActorOf, PERSON_ONLY_STATUSES } from "../projectWork/index.js";
import { AgentAttentionReasonSchema, AgentAttentionRunSchema } from "@rainver/protocol";
import { runTurnState, attentionWorkspaceWait, attentionResourceWait } from "../runs/index.js";
import { attentionGroup, initiallyUnread, isMine, createAgentWorkResolver, reasonNeedsUser, runResultRevision, supersededAgentRuns } from "./semantics.js";
import { subjectId, type RunFact, type TaskFact, type StoredRead, type ExtraSubject, type OwnActivity } from "./repository.js";
export function readState(subject: AgentAttentionRevision, stored: StoredRead | undefined, defaults: boolean): AgentAttentionReadState {
  return {
    subject,
    unread: stored ? stored.manual_unread || !isDeepStrictEqual(subject, stored.last_read_revision_json) : defaults,
    manual_unread: stored?.manual_unread ?? false,
    read_at: stored?.read_at ? new Date(stored.read_at).toISOString() : null,
    state_version: stored?.state_version ?? 0
  };
}
export const workKey = (space: string, identity: AgentWorkItem["identity"]) => `${space}:${identity.kind}:${identity.source_id}`;

/**
 * Which member Run each reason and reading subject of a projected work belongs
 * to (`null` = the work itself: Task and merge state). Paging metadata of this
 * projection, not part of the wire DTO; `boundWork` reads it to page reasons and
 * subjects with their Runs. A work that did not come from `projectWorks` pages
 * everything as work-level, ahead of its Runs.
 */
const membership = new WeakMap<AgentWorkItem, { reasons: Map<AgentAttentionReason, string | null>; reads: Map<AgentAttentionReadState, string | null> }>();
const iso = (value: string) => new Date(value).toISOString();
const actor = (id: string | null) => ({
  kind: id ? "user" as const : null,
  id,
  display_name: null
});
const terminal = new Set(["succeeded", "degraded", "failed", "cancelled", "orphaned"]);
/** The Session a Run speaks in, directly or through its group. */
const sessionOf = (run: RunFact) => run.session_id ?? run.group?.session_id ?? null;
/**
 * A Session-bound Run whose Session the viewer can no longer read (archived,
 * left Room): its reply was a `message` subject while the Session was readable,
 * and its fallback `run_result` is that same, already-delivered reply under
 * another identity. It is history — read by default and never a new notice.
 */
export const sessionDetached = (run: RunFact) => sessionOf(run) !== null && !run.session_readable;

function runHumanReasons(run: RunFact): AgentAttentionReason[] {
  if (run.access_level !== "full") return [];
  const reasons: AgentAttentionReason[] = [];
  if (run.question_open && run.message_id && run.session_id && run.agent_id) {
    reasons.push({ kind: "awaiting_answer", message_id: run.message_id,
      session_id: run.session_id, agent_id: run.agent_id, responsible: actor(run.question_user_id) });
  }
  if (run.status === "waiting_for_review") {
    const responsible = actor(run.instructed_by_user_id ?? run.owner_user_id);
    if (run.supervisor_review) reasons.push({ kind: "run_decision", run_id: run.id, responsible });
    else if (run.authorization_pending) reasons.push({
      kind: "authorization", run_id: run.id, authorization_request_id: run.authorization_request_id, responsible
    });
  }
  return reasons;
}

/** Complete authorized facts only. Never loads Turn bodies or guesses meaning from prose. */
export function projectWorks(input: {
  userId: string;
  baseline: string;
  runs: RunFact[];
  tasks: TaskFact[];
  reads: StoredRead[];
  extras: ExtraSubject[];
  activity?: OwnActivity[];
  integrations?: ReadonlyMap<string, ConversationIntegrationSummary>;
  currentList?: boolean;
  /** Supplied only for proven Run progress with otherwise identical inputs. */
  progress?: { previous: ReadonlyMap<string, AgentWorkItem>; changed: ReadonlySet<string> };
}): AgentWorkItem[] {
  const runsById = new Map(input.runs.map(run => [run.id, run]));
  const uniqueRuns = [...runsById.values()];
  const resolve = createAgentWorkResolver(uniqueRuns);
  const replaced = supersededAgentRuns(uniqueRuns, resolve);
  const visibleRunIds = new Set(uniqueRuns.map(r => r.id));
  const visibleRunId = (id: string | null | undefined) => id && visibleRunIds.has(id) ? id : null;
  const readableSessions = new Set(uniqueRuns.flatMap(run => {
    const id = run.group?.session_id ?? run.session_id;
    return id && run.session_readable ? [`${run.space_id}:${id}`] : [];
  }));
  const tasks = new Map(input.tasks.map(t => [t.id, t]));
  const groups = new Map<string, {
    identity: AgentWorkItem["identity"];
    runs: RunFact[];
  }>();
  for (const run of uniqueRuns) {
    if (run.execution_kind !== "agent" || !run.agent_id) continue;
    let identity = resolve(run.id);
    if (!identity) continue;
    if (identity.kind === "session" && !readableSessions.has(`${run.space_id}:${identity.source_id}`) || identity.kind === "task" && (!tasks.has(identity.source_id) || tasks.get(identity.source_id)!.space_id !== run.space_id)) {
      identity = {
        kind: "run",
        source_id: run.id
      };
    }
    const key = workKey(run.space_id, identity);
    const group = groups.get(key) ?? {
      identity,
      runs: []
    };
    group.runs.push(run);
    groups.set(key, group);
  }
  const states = new Map(input.reads.map(s => [`${s.space_id}:${s.work_kind}:${s.work_source_id}:${s.read_subject_kind}:${s.read_subject_id}`, s]));
  const ownActivity = new Map((input.activity ?? []).map(entry => [`${entry.space_id}:${entry.session_id}`, Date.parse(entry.at)]));
  const delegated = (run: RunFact) => Boolean(run.delegation_id && run.parent_run_id);
  const extrasByRun = new Map<string, ExtraSubject[]>();
  const extrasByTask = new Map<string, ExtraSubject[]>();
  for (const extra of input.extras) {
    const index = extra.run_id ? extrasByRun : extrasByTask;
    const id = extra.run_id ?? extra.task_id;
    if (id) {
      const key = `${extra.space_id}:${id}`;
      const batch = index.get(key) ?? [];
      batch.push(extra);
      index.set(key, batch);
    }
  }
  const hasHumanReason = (run: RunFact) => !replaced.has(run.id) && (
    runHumanReasons(run).some(reason => reasonNeedsUser(reason, input.userId)) ||
    extrasByRun.get(`${run.space_id}:${run.id}`)?.some(extra => reasonNeedsUser(extra.reason, input.userId))
  );
  const routine = (run: RunFact) => {
    if (run.routine_background) return true;
    if (run.is_workspace_merge || !["job", "delegation", "continuation"].includes(run.trigger_origin ?? "")) return false;
    return [run.root_run_id, run.parent_run_id, run.cause_run_id].some(id => {
      const ancestor = id ? runsById.get(id) : undefined;
      return ancestor?.space_id === run.space_id && ancestor.routine_background;
    });
  };
  return [...groups.entries()].flatMap(([key, {
    identity,
    runs: members
  }]) => {
    // Check every member, including quiet children that can become actionable.
    const previous = input.progress?.previous.get(key);
    if (previous && !members.some(run => input.progress!.changed.has(run.id))) return [previous];
    const runs = input.currentList && identity.kind !== "task"
      ? members.filter(run => !routine(run) || hasHumanReason(run))
      : members;
    if (!runs.length) return [];
    const current = runs.filter(run => !replaced.has(run.id));
    const first = runs.find(run => identity.kind === "session" && run.session_id === identity.source_id && run.session_readable) ?? runs[0]!;
    const task = identity.kind === "task" ? tasks.get(identity.source_id) : undefined;
    const responsible = task ? responsibleActorOf(task) : actor(null);
    const reasons: AgentAttentionReason[] = [];
    const reads: AgentAttentionReadState[] = [];
    const owners = { reasons: new Map<AgentAttentionReason, string | null>(), reads: new Map<AgentAttentionReadState, string | null>() };
    let lastActivity = -Infinity;
    const recordActivity = (timestamp: number) => {
      lastActivity = lastActivity > timestamp ? lastActivity : timestamp;
    };
    for (const run of runs) recordActivity(Date.parse(run.ended_at ?? run.started_at ?? run.created_at));
    if (task) recordActivity(Date.parse(task.updated_at));
    const integration = identity.kind === "session"
      ? input.integrations?.get(integrationSessionKey(first.space_id, identity.source_id)) : undefined;
    if (integration) recordActivity(new Date(integration.at).getTime());
    const readAt = new Map<AgentAttentionReadState, number>();
    const decidedAt = new Map<AgentAttentionReadState, number>();
    /** Chat-ordered subjects and the Session (`space:session`) whose transcript orders them. */
    const chat = new Map<AgentAttentionReadState, string>();
    const confirmedAt = new Map<string, number>();
    const reason = (value: AgentAttentionReason, runId: string | null) => { reasons.push(value); owners.reasons.set(value, runId); };
    const add = (subject: AgentAttentionRevision, at: string, active: boolean, open: boolean, run: RunFact | null, unreadByDefault = true) => {
      const stored = states.get(`${key}:${subject.kind}:${subjectId(subject)}`);
      const state = readState(subject, stored, unreadByDefault && initiallyUnread({
        result_at: at,
        baseline_at: input.baseline,
        active,
        open_reason: open
      }));
      reads.push(state);
      owners.reads.set(state, run?.id ?? null);
      const timestamp = Date.parse(at);
      readAt.set(state, timestamp);
      if (stored) decidedAt.set(state, Date.parse(stored.updated_at));
      recordActivity(timestamp);
      // A delegated child's own result is not a reply in its parent's transcript.
      const session = run && run.session_readable ? sessionOf(run) : null;
      if (session && (subject.kind === "message" || subject.kind === "run_result" && !delegated(run!))) {
        if (run!.access_level === "full") state.conversation_session_id = session;
        chat.set(state, `${run!.space_id}:${session}`);
      }
    };
    if (task && PERSON_ONLY_STATUSES.includes(task.status as typeof PERSON_ONLY_STATUSES[number])) {
      reason({
        kind: "task",
        task_id: task.id,
        status: task.status!,
        responsible
      }, null);
      add({
        kind: "task",
        schema_version: 1,
        task_id: task.id,
        revision: `${task.status}:${iso(task.updated_at)}`
      }, task.updated_at, false, true, null);
    }
    const runById = new Map(current.map(run => [run.id, run]));
    const extras = current.flatMap(run => extrasByRun.get(`${run.space_id}:${run.id}`) ?? []);
    if (task) extras.push(...(extrasByTask.get(`${task.space_id}:${task.id}`) ?? []));
    for (const extra of extras) {
      const parsed = AgentAttentionReasonSchema.safeParse(extra.reason);
      if (!parsed.success) continue;
      reason(parsed.data, extra.run_id);
      add(extra.subject, extra.at, false, true, extra.run_id ? runById.get(extra.run_id) ?? null : null);
    }
    const waits = new Map(current.map(run => [run.id, attentionResourceWait({
      status: run.status,
      workspace: run.status === 'running' && attentionWorkspaceWait(run.id),
      quota: run.wait_quota,
      turn: run.wait_turn,
      scope: run.wait_scope
    })]));
    for (const run of current) {
      const full = run.access_level === "full";
      for (const human of runHumanReasons(run)) {
        reason(human, run.id);
        if (human.kind === "run_decision") {
          add({
            kind: "run_decision",
            schema_version: 1,
            run_id: run.id,
            revision: `${run.attempt_id ?? run.id}:waiting_for_review`
          }, run.ended_at ?? run.created_at, false, true, run);
        } else if (human.kind === "authorization" && human.authorization_request_id) {
          add({
            kind: "authorization",
            schema_version: 1,
            authorization_request_id: human.authorization_request_id,
            revision: "pending"
          }, run.ended_at ?? run.created_at, false, true, run);
        }
      }
      const wait = waits.get(run.id);
      if (wait) reason({
        kind: "resource",
        run_id: run.id,
        code: wait,
        dependency_run_ids: run.dependency_run_ids.slice(0, 100)
      }, run.id);
      // Content delivery owns successful Following results. Existing stored Run
      // unread flags must not keep creating reminders for background checks.
      const quietResult = run.reading_background && !['failed', 'degraded', 'cancelled', 'orphaned'].includes(run.status) && !run.question_open;
      // Handoff results remain in execution history. The owning turn, after
      // its delegation results settle and the final reply is delivered, owns
      // the completion subject. A human question remains immediately actionable.
      const turn = runTurnState(run.status, run.chat_completed, run.is_chat_turn);
      const awaitingCompletion = delegated(run) || run.pending_delegations || run.superseded_by_delegation_continuation
        || turn === 'working' || turn === 'blocked';
      if (quietResult || (!run.question_open && awaitingCompletion)) continue;
      const result = terminal.has(run.status) && run.attempt_id && run.result_at
        ? runResultRevision({run_id: run.id, attempt_id: run.attempt_id, revision: `${run.status}:${iso(run.result_at)}`}) : null;
      if (full && run.message_id && run.message_revision && run.message_at) {
        // The merge notice replaces an older fallback result. Honor an exact
        // read of that result made after this notice was posted.
        const legacy = run.workspace_merge_outcome && result ? states.get(`${key}:run_result:${run.id}`) : undefined;
        const alreadyRead = Boolean(legacy?.read_at && !legacy.manual_unread
          && isDeepStrictEqual(legacy.last_read_revision_json, result) && Date.parse(legacy.read_at) >= Date.parse(run.message_at));
        const session = alreadyRead ? sessionOf(run) : null;
        if (session && run.result_at) {
          const sessionKey = `${run.space_id}:${session}`;
          confirmedAt.set(sessionKey, Math.max(confirmedAt.get(sessionKey) ?? -Infinity, Date.parse(run.result_at)));
        }
        add({
          kind: "message",
          schema_version: 1,
          message_id: run.message_id,
          revision: run.message_revision
        }, run.message_at, false, run.question_open, run, !alreadyRead);
      } else if (result && run.result_at && !run.workspace_merge_run) {
        // Background merge attempts without a transcript notice are history.
        add(result, run.result_at, false, false, run, !sessionDetached(run));
      }
    }
    // Chat reading: each readable Session of the work has a read cursor, the
    // latest of (a) the newest reply/result in that Session the person confirmed
    // on any surface and (b) the person's own latest message there — replying is
    // reading everything before it in that transcript. Its older replies and
    // results are read; nothing is written for them. A subject at the same
    // instant, anything newer, other Sessions' replies and delegated children's
    // own results keep their own state. A manual unread holds until the next
    // view or an own reply in its Session made after that decision; the other
    // subject kinds (task, merge, proposal, authorization, decision) are closed
    // by their own actions.
    for (const [state, session] of chat) {
      if (!state.unread && state.read_at) confirmedAt.set(session, Math.max(confirmedAt.get(session) ?? -Infinity, readAt.get(state)!));
    }
    for (const [state, session] of chat) {
      const ownAt = ownActivity.get(session) ?? -Infinity;
      if (!state.unread || readAt.get(state)! >= Math.max(confirmedAt.get(session) ?? -Infinity, ownAt)) continue;
      if (state.manual_unread && !((decidedAt.get(state) ?? Infinity) < ownAt)) continue;
      state.unread = false;
      state.manual_unread = false;
    }
    reads.sort((a, b) => `${a.subject.kind}:${subjectId(a.subject)}`.localeCompare(`${b.subject.kind}:${subjectId(b.subject)}`));
    // Keep the existing wire order without serializing each reason on every comparison.
    const orderedReasons = reasons.length > 1
      ? reasons.map(value => ({ value, key: JSON.stringify(value) }))
        .sort((a, b) => a.key.localeCompare(b.key)).map(({ value }) => value)
      : reasons;
    const unread = reads.some(s => s.unread);
    const active = Boolean(integration?.active) || current.some(r => runTurnState(r.status, r.chat_completed, r.is_chat_turn) === 'working' && r.status !== 'queued' && r.status !== 'waiting_for_dependency' && !waits.get(r.id));
    const queued = current.some(r => r.status === "queued" || r.status === "waiting_for_dependency");
    const mine = isMine({
      viewer_user_id: input.userId,
      owner_user_ids: runs.flatMap(r => r.owner_user_id ? [r.owner_user_id] : []),
      instructed_by_user_ids: runs.flatMap(r => r.instructed_by_user_id ? [r.instructed_by_user_id] : []),
      responsible,
      reasons
    });
    const dtoRuns: AgentAttentionRun[] = runs.sort((a, b) => a.id.localeCompare(b.id)).map(r => {
      const linksVisible = r.session_readable || !r.session_id && !r.group?.session_id;
      const parsedSource = AgentAttentionRunSchema.shape.contract_source.safeParse(r.contract_source);
      const source = parsedSource.success ? parsedSource.data : null;
      const sourceVisible = source?.kind === "delegation" ? linksVisible && Boolean(visibleRunId(r.parent_run_id)) : source?.kind === "task" ? source.id !== null && tasks.has(source.id) : linksVisible;
      return {
        run_id: r.id,
        agent_id: r.agent_id!,
        agent_name: r.agent_name ?? null,
        runtime_key: r.runtime_key ?? null,
        started_at: r.started_at ? iso(r.started_at) : null,
        status: r.status,
        status_version: r.status_version,
        turn_state: r.access_level === 'full' ? waits.get(r.id) === 'workspace' ? 'blocked' : runTurnState(r.status, r.chat_completed, r.is_chat_turn) : null,
        blocked_on: waits.get(r.id) === 'workspace' ? 'workspace' : r.access_level === 'full' && r.status === 'waiting_for_review' ? r.supervisor_review ? 'run_decision' : 'authorization' : null,
        trigger_origin: r.trigger_origin as AgentAttentionRun["trigger_origin"],
        parent_run_id: visibleRunId(r.parent_run_id),
        root_run_id: visibleRunId(r.root_run_id),
        cause_run_id: visibleRunId(r.cause_run_id),
        run_group_id: r.session_readable || !r.session_id && !r.group?.session_id ? r.group?.id ?? null : null,
        delegation_id: visibleRunId(r.parent_run_id) && linksVisible ? r.delegation_id ?? null : null,
        session_id: r.session_readable ? r.session_id ?? null : null,
        room_id: r.session_readable ? r.room_id : null,
        task_role: r.task_role,
        task_run_role: r.task_run_role,
        run_role: r.run_role,
        plan_id: r.plan_id,
        plan_node_id: r.plan_node_id,
        workflow_execution_id: r.workflow_execution_id,
        contract_source: source && !sourceVisible ? {
          ...source,
          id: null
        } : source,
        automation_id: r.automation_id,
        autonomy_tick_id: r.autonomy_tick_id,
        autonomy_candidate_id: r.autonomy_candidate_id,
        owner_user_id: r.owner_user_id,
        instructed_by_user_id: r.instructed_by_user_id,
        ended_at: r.ended_at ? iso(r.ended_at) : null,
        retry_of_run_id: visibleRunId(r.retry_of_run_id),
        retry_superseded: replaced.has(r.id)
      };
    });
    const item = {
      identity,
      work_key: key,
      ...(integration ? { workspace_integration_status: integration.status } : {}),
      space_id: first.space_id,
      project_id: task?.project_id ?? first.project_id,
      project_name: (task?.project_id ? task.project_name : first.project_name) ?? null,
      title: task?.title ?? first.session_title ?? first.group_title ?? "Agent work",
      source_run_id: visibleRunId(task?.source_run_id),
      access_level: runs.every(r => r.access_level === 'full') ? 'full' : 'summary',
      group: attentionGroup({
        viewer_user_id: input.userId,
        reasons,
        active,
        queued,
        resource_wait: [...waits.values()].some(Boolean),
        blocked: current.some(r => r.status === 'waiting_for_review'),
        terminal: !active && !queued,
        unread
      }),
      mine,
      responsible,
      task_status: task?.status ?? null,
      task_completed_at: task?.completed_at ? iso(task.completed_at) : null,
      runs: dtoRuns,
      reasons: orderedReasons,
      read_states: reads,
      unread,
      unread_session_ids: [...new Set([
        ...[...chat].filter(([state]) => state.unread).map(([, session]) => session.slice(first.space_id.length + 1)),
      ])].sort(),
      last_activity_at: new Date(lastActivity).toISOString(),
      visible_run_count: runs.length,
      runs_next_cursor: null,
      operations: identity.kind === 'task' ? [{
        kind: 'open_task',
        space_id: first.space_id,
        task_id: identity.source_id
      }] : identity.kind === 'session' && first.agent_id ? [{
        kind: 'open_session',
        space_id: first.space_id,
        session_id: identity.source_id,
        room_id: first.room_id,
        agent_id: first.agent_id
      }] : []
    } satisfies AgentWorkItem;
    membership.set(item, owners);
    return [item];
  });
}

/** Wire caps of one work's child arrays (`AgentWorkItemSchema`). */
export const CHILD_PAGE_LIMIT = 100;
type ChildEntry = { run: AgentAttentionRun } | { reason: AgentAttentionReason } | { read: AgentAttentionReadState };

/**
 * One child page: the work's own (Task/merge) reasons and reading subjects, then
 * each member Run immediately followed by exactly the reasons and subjects that
 * belong to it, cut so no array exceeds the wire cap of 100. A Run and its
 * subjects stay on one page unless they alone exceed a cap; then the remainder
 * continues on the next page, which a client appends. A subject therefore never
 * precedes its Run, a client only ever holds subjects whose Runs it can show,
 * and it acknowledges nothing it has not loaded. The cursor is the entry offset.
 */
export function boundWork(item: AgentWorkItem, cursor?: string): AgentWorkItem {
  let offset = 0;
  if (cursor) {
    try {
      const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (!Number.isSafeInteger(value.offset) || value.offset < 0 || value.key !== item.work_key) throw new Error();
      offset = value.offset;
    } catch {
      throw new HttpError(422, "Invalid child cursor");
    }
  }
  const owners = membership.get(item);
  const units = new Map<string | null, ChildEntry[]>([[null, []]]);
  for (const run of item.runs) units.set(run.run_id, [{ run }]);
  const unitOf = (runId: string | null | undefined) => units.get(runId ?? null) ?? units.get(null)!;
  for (const reason of item.reasons) unitOf(owners?.reasons.get(reason)).push({ reason });
  for (const read of item.read_states) unitOf(owners?.reads.get(read)).push({ read });
  const entries: ChildEntry[] = [];
  const starts = new Set<number>();
  for (const unit of units.values()) { starts.add(entries.length); entries.push(...unit); }
  const page = { runs: [] as AgentAttentionRun[], reasons: [] as AgentAttentionReason[], read_states: [] as AgentAttentionReadState[] };
  const target = (entry: ChildEntry): unknown[] => "run" in entry ? page.runs : "reason" in entry ? page.reasons : page.read_states;
  let next = offset;
  for (; next < entries.length; next++) {
    if (starts.has(next) && next > offset) {
      // Start a unit only when all of it fits; an oversized unit starts a fresh page.
      let end = next + 1;
      while (end < entries.length && !starts.has(end)) end++;
      const need = { runs: 0, reasons: 0, read_states: 0 };
      for (const entry of entries.slice(next, end)) need["run" in entry ? "runs" : "reason" in entry ? "reasons" : "read_states"]++;
      if ((Object.keys(need) as (keyof typeof need)[]).some(name => need[name] && page[name].length + need[name] > CHILD_PAGE_LIMIT)) break;
    }
    const entry = entries[next]!, list = target(entry);
    if (list.length >= CHILD_PAGE_LIMIT) break;
    list.push("run" in entry ? entry.run : "reason" in entry ? entry.reason : entry.read);
  }
  return {
    ...item,
    ...page,
    runs_next_cursor: next < entries.length ? Buffer.from(JSON.stringify({
      offset: next,
      key: item.work_key
    })).toString("base64url") : null
  };
}

/** List callers may already hold a bounded page; projected works retain their child ownership index. */
export function firstWorkPage(item: AgentWorkItem): AgentWorkItem {
  return membership.has(item) ? boundWork(item) : item;
}

/**
 * The part of projected works that belongs to one conversation: current Runs
 * speaking in it and reasons owned by those Runs (a question also names this
 * conversation). A Task's Runs in other conversations, its Task/merge reasons
 * and other conversations' questions stay out. Reasons repeated across works
 * (a promoted child) appear once.
 */
export function conversationSlice(items: readonly AgentWorkItem[], spaceId: string, sessionId: string, sessionRunIds: ReadonlySet<string>) {
  const runs = new Map<string, AgentAttentionRun>();
  const reasons = new Map<string, AgentAttentionReason>();
  const taskIds = new Set<string>();
  for (const item of items) {
    if (item.space_id !== spaceId) continue;
    const owners = membership.get(item);
    let touches = false;
    for (const run of item.runs) {
      if (!sessionRunIds.has(run.run_id)) continue;
      touches = true;
      if (!run.retry_superseded) runs.set(run.run_id, run);
    }
    for (const reason of item.reasons) {
      const owner = owners?.reasons.get(reason) ?? null;
      if (!owner || !sessionRunIds.has(owner)) continue;
      if (reason.kind === "awaiting_answer" && reason.session_id !== sessionId) continue;
      reasons.set(JSON.stringify(reason), reason);
    }
    if (touches && item.identity.kind === "task") taskIds.add(item.identity.source_id);
  }
  return { runs: [...runs.values()], reasons: [...reasons.values()], task_ids: [...taskIds].sort() };
}

/**
 * Keyset page over Runs, newest first by immutable creation time, then Run id.
 * A Run created later appears before the cursor, never shifts a later page;
 * the cursor is bound to its subject (`key`) and rejected for another.
 */
export function resultPage(runs: readonly AgentAttentionRun[], createdAt: ReadonlyMap<string, number>, key: string, cursor: string | undefined, limit: number) {
  /** Creation time in epoch milliseconds; ties fall back to the Run id. */
  const at = (run: AgentAttentionRun) => createdAt.get(run.run_id)!;
  const ordered = runs.filter(run => !run.retry_superseded && createdAt.has(run.run_id))
    .sort((a, b) => at(b) - at(a) || b.run_id.localeCompare(a.run_id));
  let start = 0;
  if (cursor) {
    let after: { at: number; id: string };
    try {
      const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
      if (value.key !== key || !Number.isSafeInteger(value.at) || typeof value.id !== "string") throw new Error();
      after = { at: value.at, id: value.id };
    } catch {
      throw new HttpError(422, "Invalid results cursor");
    }
    start = ordered.findIndex(run => at(run) < after.at || at(run) === after.at && run.run_id.localeCompare(after.id) < 0);
    if (start < 0) start = ordered.length;
  }
  const page = ordered.slice(start, start + limit);
  const last = page.at(-1);
  return {
    runs: page,
    next_cursor: last && start + limit < ordered.length
      ? Buffer.from(JSON.stringify({ key, at: at(last), id: last.run_id })).toString("base64url") : null,
  };
}
