/**
 * `information.topic_relation.manage`: the person's own Web personal Assistant organises their followed topics.
 *
 * The same writer as the person's own command (`createRelation`, `revokeRelation`), in the person's own personal
 * Assistant turn alone (`libraryLinkReader`) while its launch is current, so the Agent never reaches a topic the person
 * does not read: both ends are rechecked by `readableGoal` under their locks, as for the person. A change is stored as
 * the Agent's (`created_by`/`revoked_by` `agent`, with this Run), shown in the person's relation history and undone by
 * them like any other. Relations only group topics for reading; collection, access and Sources never change.
 *
 * Budget: at most `INFORMATION_AGENT_RELATION_DAILY_BUDGET` Agent changes (creations and undos together) per person in
 * any rolling day, counted under the person's row lock; asking again for an active relation (or undoing one already
 * undone) changes nothing and costs nothing.
 */
import {
  INFORMATION_AGENT_RELATION_DAILY_BUDGET, InformationTopicRelationManageInputSchema, type SystemActionId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { lockPersonalReceiptSpace } from "../access/personalSpace.js";
import { launchReads } from "../agents/personalAccountRead.js";
import { dbPool, HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { AgentRunRecord, RunRecord } from "../runs/repository.js";
import { runToolRequest } from "../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { libraryLinkReader } from "../sources/libraryLinks/turn.js";
import { createRelation, readableGoal, relationRows, revokeRelation, type RelationRow } from "./repository.js";

const TOOL = "information.topic_relation.manage";
type Refusal = "information_personal_assistant_required" | "information_relation_budget_exhausted" | "information_relation_refused";
const refusal = (error: Refusal, message: string) => ({ modelResult: { ok: false as const, error, message }, summary: { tool_name: TOOL, ok: false, error } });

async function agentChangesToday(db: Queryable, person: string): Promise<number> {
  return (await db.query<{ n: number }>(
    `SELECT (count(*) FILTER (WHERE created_by='agent' AND created_at > now() - interval '1 day')
           + count(*) FILTER (WHERE revoked_by='agent' AND revoked_at > now() - interval '1 day'))::int AS n
       FROM information_topic_relations WHERE owner_user_id=$1`,
    [person])).rows[0]!.n;
}

/** The relation as the person reads it now: an end they no longer read is null. */
async function relationOut(db: Queryable, person: string, row: RelationRow) {
  const readable = async (space: string, goal: string) => (await readableGoal(db, person, { space_id: space, goal_id: goal })) ? goal : null;
  return {
    relation_id: row.id, kind: row.kind, status: row.status,
    from_goal_id: await readable(row.from_space_id, row.from_goal_id), to_goal_id: await readable(row.to_space_id, row.to_goal_id),
    created_by: row.created_by, revoked_by: row.revoked_by,
  };
}

export async function manageTopicRelationForAssistant(config: ServerConfig, run: RunRecord, rawInput: unknown) {
  const input = InformationTopicRelationManageInputSchema.parse(rawInput);
  const caller = runToolRequest();
  const pool = dbPool(config);
  const person = caller?.launchId && !caller.signal?.aborted ? await libraryLinkReader(pool, run) : null;
  if (!person || !caller) return refusal("information_personal_assistant_required", "Topics are organised only in the person's own personal Assistant conversation. Say so, and that they can ask there or use My follows in the app.");
  return withQueryableTransaction(pool, async tx => {
    const personalSpaceId = await lockPersonalReceiptSpace(tx, person);
    if (await launchReads(tx, run as AgentRunRecord, caller, true) === null) throw new HttpError(403, "The relation launch is no longer authorized.");
    await tx.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [person]);
    const used = await agentChangesToday(tx, person);
    const active = await relationRows(tx, person);
    // A change that changes nothing is answered without spending the budget.
    const noop = input.action === "create"
      ? active.find(row => row.kind === input.kind && row.from_goal_id === input.from.goal_id && row.to_goal_id === input.to.goal_id) ?? null
      : (await tx.query<{ status: string }>("SELECT status FROM information_topic_relations WHERE id=$1 AND owner_user_id=$2", [input.relation_id, person])).rows[0]?.status === "revoked"
        ? (await relationRows(tx, person, true)).find(row => row.id === input.relation_id) ?? null : null;
    if (!noop && used >= INFORMATION_AGENT_RELATION_DAILY_BUDGET) {
      return refusal("information_relation_budget_exhausted", `The Assistant has made ${used} topic organisation changes for this person in the last day, its daily limit. Nothing changed: tell them they can organise topics themselves under Information → My follows, or ask again tomorrow.`);
    }
    let row: RelationRow;
    try {
      row = noop ?? (input.action === "create"
        ? await createRelation(tx, { userId: person, personalSpaceId, kind: input.kind, from: input.from, to: input.to, reason: input.reason, createdBy: "agent", runId: run.id })
        : await revokeRelation(tx, person, input.relation_id, "agent"));
    } catch (error) {
      if (error instanceof HttpError && error.statusCode < 500) {
        // A topic the person does not read and a relation that is not theirs read the same: nothing names either.
        const body = error.responseBody as { code?: unknown } | undefined;
        const code = typeof body?.code === "string" ? body.code : null;
        return refusal("information_relation_refused", code ? `Refused (${code}): ${error.message}. Nothing changed.` : "No such topic or relation among the person's own. Nothing changed; read information.center.read show follows again and copy the ids exactly.");
      }
      throw error;
    }
    const spent = noop ? 0 : 1;
    return {
      modelResult: {
        ok: true as const, relation: await relationOut(tx, person, row),
        budget_remaining: Math.max(0, INFORMATION_AGENT_RELATION_DAILY_BUDGET - used - spent),
        next_step: "Tell the person what changed. It is recorded as your change in their relation history (Information → My follows), where they can undo it. Collection, access and Sources did not change.",
      },
      summary: { tool_name: TOOL, ok: true },
    };
  });
}

export function registerInformationRelationExecutor(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async input => manageTopicRelationForAssistant(config, run, input));
}
