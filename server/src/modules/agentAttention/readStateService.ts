import { admitAttention, type AdmittedAttention } from './admission.js';
import { isDeepStrictEqual } from "node:util";
import type { AgentAttentionReadRequest, AgentAttentionReadState, AgentAttentionViewRequest, AgentAttentionViewResult, AgentWorkIdentity } from "@rainver/protocol";
import { withQueryableTransaction } from "../routeUtils/common.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { AgentAttentionRepository, type StoredRead, type WorkTarget } from "./repository.js";
import { subjectId } from "./subjectIdentity.js";
import { projectWorks, workKey, readState } from "./readModel.js";

const storedReadKey = (row: Pick<StoredRead, "space_id" | "work_kind" | "work_source_id" | "read_subject_kind" | "read_subject_id">) =>
  `${row.space_id}:${row.work_kind}:${row.work_source_id}:${row.read_subject_kind}:${row.read_subject_id}`;

export async function loadWorks(db: Queryable, userId: string, enabledAt?: string, target?: WorkTarget, purpose: "display" | "read_state" | "current_list" = "display") {
  const repository = new AgentAttentionRepository(db);
  const baseline = enabledAt ?? (await repository.baseline(userId));
  return projectWorks({
    userId,
    baseline,
    ...(await repository.facts(userId, target, purpose === "read_state" ? "read_state" : "display")),
    currentList: purpose === "current_list"
  });
}

/** Projects read-state works from an already-locked admission, reading only baseline + fresh read states. */
export async function loadWorksFromAdmitted(db: Queryable, admitted: AdmittedAttention) {
  const repository = new AgentAttentionRepository(db);
  const baseline = await repository.baseline(admitted.userId);
  if (!admitted.runs.length) return [];
  const reads = await repository.readStatesForRuns(
    admitted.userId,
    { space_id: admitted.spaceId, identity: admitted.identity },
    admitted.runs,
  );
  return projectWorks({
    userId: admitted.userId,
    baseline,
    runs: admitted.runs,
    tasks: admitted.tasks,
    reads,
    extras: admitted.extras,
    activity: [],
    integrations: new Map(),
  });
}

export function findWork(items: Awaited<ReturnType<typeof loadWorks>>, spaceId: string, identity: AgentWorkIdentity) {
  const item = items.find(i => i.work_key === workKey(spaceId, identity));
  if (!item) throw new HttpError(404, "Agent work not found");
  return item;
}
/**
 * The work a reader means by this identity. An execution that belongs to a
 * larger work (its Task, conversation or group) names that work, so an old
 * link to one execution still reaches the whole. Only authorized members are
 * searched, so this grants nothing the owning work did not already show.
 */
export function findOwningWork(items: Awaited<ReturnType<typeof loadWorks>>, spaceId: string, identity: AgentWorkIdentity) {
  const owner = identity.kind === "run"
    ? items.find(i => i.space_id === spaceId && i.runs.some(run => run.run_id === identity.source_id)) : undefined;
  return owner ?? findWork(items, spaceId, identity);
}

/** Serializes only this user's subject decisions; no business state is written. */
export async function changeReadState(pool: Queryable, userId: string, input: AgentAttentionReadRequest): Promise<AgentAttentionReadState> {
  return withQueryableTransaction(pool, async db => {
    const admitted = await admitAttention(db, userId, input.space_id, input.identity);
    const repository = new AgentAttentionRepository(db);
    const lockKey = `${userId}:${workKey(input.space_id, input.identity)}:${input.subject.kind}:${subjectId(input.subject)}`;
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [lockKey]);
    const item = findWork(await loadWorksFromAdmitted(db, admitted), input.space_id, input.identity);
    const current = item.read_states.find(s => s.subject.kind === input.subject.kind && subjectId(s.subject) === subjectId(input.subject));
    if (!current) throw new HttpError(404, "Read subject not found in this work");
    if (current.state_version !== input.state_version || !isDeepStrictEqual(current.subject, input.subject)) {
      throw new HttpError(409, "Attention read state changed", {
        current
      });
    }
    const [stored] = await repository.writeReads(userId, [input]);
    if (!stored) throw new HttpError(409, "Attention read state changed", {
      current
    });
    return { ...current, ...readState(current.subject, stored, current.unread) };
  });
}

/**
 * A conversation surface displayed these subjects. The server resolves which
 * authorized work and current revisions that means and records a read for each
 * one still unread, including a manual unread: viewing again is the next view
 * that decision waits for. Unknown or unauthorized ids are ignored; a lost CAS
 * race is left for the next report. Nothing else is acknowledged.
 */
export async function recordViews(pool: Queryable, userId: string, input: AgentAttentionViewRequest): Promise<AgentAttentionViewResult> {
  return withQueryableTransaction(pool, async db => {
    const target: WorkTarget = { space_id: input.space_id, identity: { kind: "session", source_id: input.session_id } };
    const admitted = await admitAttention(db, userId, input.space_id, target.identity);
    const repository = new AgentAttentionRepository(db);
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`${userId}:${input.space_id}:views:${input.session_id}`]);
    const baseline = await repository.baseline(userId);
    if (!admitted.runs.length) return { read_count: 0, read_states: [] };
    const ids = new Set(input.message_ids);
    const key = (result: { run_id: string; attempt_id: string; revision: string }) =>
      JSON.stringify([result.run_id, result.attempt_id, result.revision]);
    const results = new Set(input.run_results?.map(key));
    const initialReads = await repository.readStatesForRuns(userId, target, admitted.runs);
    const project = (reads: StoredRead[]) => projectWorks({
      userId,
      baseline,
      runs: admitted.runs,
      tasks: admitted.tasks,
      reads,
      extras: admitted.extras,
      activity: [],
      integrations: new Map(),
    });
    const items = project(initialReads);
    const inSession = (state: AgentAttentionReadState) => state.conversation_session_id === input.session_id;
    const displayed = (state: AgentAttentionReadState) => {
      if (!inSession(state)) return false;
      const subject = state.subject;
      if (subject.kind === "message") return ids.has(subject.message_id);
      return subject.kind === "run_result" && results.has(key(subject));
    };
    const decisions: AgentAttentionReadRequest[] = [];
    let hadDisplay = false;
    for (const item of items) {
      if (item.space_id !== input.space_id) continue;
      for (const state of item.read_states) {
        if (!displayed(state)) continue;
        hadDisplay = true;
        if (state.unread) decisions.push({ identity: item.identity, space_id: item.space_id,
          subject: state.subject, state_version: state.state_version, action: "read" });
      }
    }
    if (!hadDisplay) return { read_count: 0, read_states: [] };
    const writtenReads = await repository.writeReads(userId, decisions);
    const read_count = writtenReads.length;
    // The conversation cursor can also mark older subjects read without a
    // write. Reproject with the committed/written read states instead of
    // reloading the full authorized source graph under the advisory lock.
    let current = items;
    if (read_count !== decisions.length) {
      current = project(await repository.readStatesForRuns(userId, target, admitted.runs));
    } else if (read_count > 0) {
      const merged = new Map(initialReads.map(row => [storedReadKey(row), row]));
      for (const row of writtenReads) merged.set(storedReadKey(row), row);
      current = project([...merged.values()]);
    }
    const states = current.flatMap(item => item.read_states).filter(inSession);
    const confirmed = states.filter(state => !state.unread);
    const receipts = [...confirmed.filter(displayed), ...confirmed.filter(state => !displayed(state))];
    return { read_count, read_states: receipts.slice(0, 200) };
  });
}
