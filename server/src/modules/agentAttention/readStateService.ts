import {admitAttention} from './admission.js';
import { isDeepStrictEqual } from "node:util";
import type { AgentAttentionReadRequest, AgentAttentionReadState, AgentAttentionViewRequest, AgentAttentionViewResult, AgentWorkIdentity } from "@rainver/protocol";
import {withQueryableTransaction} from "../routeUtils/common.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { AgentAttentionRepository, subjectId, type WorkTarget } from "./repository.js";
import { projectWorks, workKey, readState } from "./readModel.js";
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
export function findWork(items: Awaited<ReturnType<typeof loadWorks>>, spaceId: string, identity: AgentWorkIdentity) {
  const item = items.find(i => i.work_key === workKey(spaceId, identity));
  if (!item) throw new HttpError(404, "Agent work not found");
  return item;
}

/** Serializes only this user's subject decisions; no business state is written. */
export async function changeReadState(pool: Queryable, userId: string, input: AgentAttentionReadRequest): Promise<AgentAttentionReadState> {
  return withQueryableTransaction(pool, async db => {
    await admitAttention(db,userId,input.space_id,input.identity);
    const repository = new AgentAttentionRepository(db);
    const lockKey = `${userId}:${workKey(input.space_id, input.identity)}:${input.subject.kind}:${subjectId(input.subject)}`;
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [lockKey]);
    const item = findWork(await loadWorks(db, userId, undefined, {
      space_id: input.space_id,
      identity: input.identity
    }, "read_state"), input.space_id, input.identity);
    const current = item.read_states.find(s => s.subject.kind === input.subject.kind && subjectId(s.subject) === subjectId(input.subject));
    if (!current) throw new HttpError(404, "Read subject not found in this work");
    if (current.state_version !== input.state_version || !isDeepStrictEqual(current.subject, input.subject)) {
      throw new HttpError(409, "Attention read state changed", {
        current
      });
    }
    const stored = await repository.writeRead(userId, input);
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
    await admitAttention(db,userId,input.space_id,{kind:"session",source_id:input.session_id});
    const repository = new AgentAttentionRepository(db);
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`${userId}:${input.space_id}:views:${input.session_id}`]);
    const ids = new Set(input.message_ids);
    const key = (result: { run_id: string; attempt_id: string; revision: string }) =>
      JSON.stringify([result.run_id, result.attempt_id, result.revision]);
    const results = new Set(input.run_results?.map(key));
    const target = { space_id: input.space_id, identity: { kind: "session" as const, source_id: input.session_id } };
    const items = await loadWorks(db, userId, undefined, target, "read_state");
    const inSession = (state: AgentAttentionReadState) => state.conversation_session_id === input.session_id;
    const displayed = (state: AgentAttentionReadState) => {
      if (!inSession(state)) return false;
      const subject = state.subject;
      if (subject.kind === "message") return ids.has(subject.message_id);
      return subject.kind === "run_result" && results.has(key(subject));
    };
    let read_count = 0;
    let hadDisplay = false;
    for (const item of items) {
      if (item.space_id !== input.space_id) continue;
      for (const state of item.read_states) {
        if (!displayed(state)) continue;
        hadDisplay = true;
        if (!state.unread) continue;
        const stored = await repository.writeRead(userId, { identity: item.identity, space_id: item.space_id, subject: state.subject, state_version: state.state_version, action: "read" });
        if (stored) read_count++;
      }
    }
    if (!hadDisplay) return { read_count, read_states: [] };
    // The conversation cursor can also mark older subjects read without a
    // write. Return the current projection, including idempotent views.
    const current = read_count ? await loadWorks(db, userId, undefined, target, "read_state") : items;
    const states = current.flatMap(item => item.read_states).filter(inSession);
    const confirmed = states.filter(state => !state.unread);
    const receipts = [...confirmed.filter(displayed), ...confirmed.filter(state => !displayed(state))];
    return { read_count, read_states: receipts.slice(0, 200) };
  });
}
