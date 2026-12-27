import { cancelComposedRun } from "./executionPolicyRuntime.js";
import { AgentCancelRunInputSchema, AgentListRunsInputSchema, AgentMessageRunInputSchema, type CanonicalToolCall } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { HttpError, withDbTransaction } from "../routeUtils/common.js";
import type { SystemActionDispatchResult } from "../systemActions/toolResult.js";
import { PgRunRepository, type AgentRunRecord } from "./repository.js";
import { authorizeRunCommand } from "./runCommandAuthority.js";
import { liveInputChannel } from "./liveInput.js";
import { liveInputDeliveryState, recordRunLiveInput } from "./liveInputService.js";
import { readDelegationScheduling } from "../agentGroups/delegationScheduling.js";

/** How long a relayed requirement waits for the working Agent's own acknowledgement before the call returns. */
const RELAY_CONFIRM_MS = 8_000;

/** Room commands deliberately cross user turns, never conversations or people. */
export class RoomRunControl {
  constructor(private readonly config: ServerConfig, private readonly pool: () => Pool) {}

  async dispatch(call: CanonicalToolCall, caller: AgentRunRecord): Promise<SystemActionDispatchResult> {
    try {
      const input: unknown = JSON.parse(call.arguments_json);
      if (call.name === "agent.message_run") return await this.relay(call, caller, AgentMessageRunInputSchema.parse(input));
      const cancel = call.name === "agent.cancel_run" ? AgentCancelRunInputSchema.parse(input) : null;
      if (!cancel) AgentListRunsInputSchema.parse(input);
      if (!caller.run_group_id || !caller.instructed_by_user_id) throw new HttpError(403, "Room run control requires a person-instructed Room run");
      const identity = { spaceId: caller.space_id, userId: caller.instructed_by_user_id };
      const repository = new PgRunRepository(this.pool());
      await authorizeRunCommand(repository, identity, caller.id, "stop");
      // Room task groups can differ between messages. Match the durable Room
      // conversation, not the latest root, and retain the instructing person.
      const candidates = await this.pool().query<{ id: string }>(
        `SELECT r.id FROM runs r
           JOIN agent_run_groups target ON target.id=r.run_group_id AND target.space_id=r.space_id
           JOIN agent_run_groups current_group ON current_group.id=$2 AND current_group.space_id=r.space_id
          WHERE r.space_id=$1 AND r.instructed_by_user_id=$3 AND r.id<>$4
            AND (target.id=current_group.id OR
              (current_group.room_id IS NOT NULL AND target.room_id=current_group.room_id
               AND target.session_id=current_group.session_id))
            AND ($5::varchar IS NOT NULL OR r.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency'))
            AND ($5::varchar IS NULL OR r.id=$5)
          ORDER BY r.created_at DESC, r.id DESC LIMIT 100`,
        [caller.space_id, caller.run_group_id, identity.userId, caller.id, cancel?.run_id ?? null],
      );
      if (cancel) {
        if (!candidates.rows.length) throw new HttpError(404, "Run not found in this Room conversation");
        await authorizeRunCommand(repository, identity, cancel.run_id, "stop");
        // Use the composed canonical stop, including process termination and finalizers.
        const result = await cancelComposedRun(this.config, {
          run_id: cancel.run_id, space_id: caller.space_id,
          requested_by_user_id: identity.userId, reason: cancel.reason,
        });
        return { modelResult: { ok: result.status === "cancelled", ...result }, summary: { tool_name: call.name, run_id: cancel.run_id, status: result.status } };
      }
      const runs = [];
      for (const { id } of candidates.rows) {
        const run = await repository.getVisibleRun(caller.space_id, identity.userId, id);
        if (run) runs.push({ run_id: run.id, agent_id: run.agent_id, status: run.status, created_at: run.created_at,
          parent_run_id: run.parent_run_id, root_run_id: run.root_run_id,
          scheduling: await readDelegationScheduling(this.pool(), run) });
      }
      return { modelResult: { ok: true, runs, limit: 100 }, summary: { tool_name: call.name, count: runs.length } };
    } catch (error) {
      if (!(error instanceof HttpError) && !(error instanceof SyntaxError) && !(error instanceof Error && error.name === "ZodError")) throw error;
      return { modelResult: { ok: false, error: error.message }, summary: { tool_name: call.name, ok: false } };
    }
  }

  /** Into the live turn of a Run this Agent delegated in the same conversation, through the person's own live-input channel. */
  private async relay(call: CanonicalToolCall, caller: AgentRunRecord, input: { run_id: string; message: string }): Promise<SystemActionDispatchResult> {
    if (!caller.run_group_id || !caller.instructed_by_user_id || !caller.session_id) throw new HttpError(403, "Room run control requires a person-instructed Room run");
    const pool = this.pool();
    const target = (await pool.query<{ status: string }>(
      `SELECT status FROM runs WHERE space_id = $1 AND id = $2 AND session_id = $3 AND instructed_by_user_id = $4
          AND delegation_id IS NOT NULL AND instructed_by_agent_id = $5 AND id <> $6`,
      [caller.space_id, input.run_id, caller.session_id, caller.instructed_by_user_id, caller.agent_id, caller.id])).rows[0];
    if (!target) throw new HttpError(404, "That is not a run you delegated in this conversation");
    const channel = target.status === "running" ? liveInputChannel(input.run_id) : undefined;
    if (!channel?.available()) {
      throw new HttpError(409, target.status === "queued" || target.status === "running"
        ? "That run has not started working yet; cancel it and delegate again with the new requirement"
        : `That run is not working now (${target.status}); delegate again with the new requirement`);
    }
    const saved = await withDbTransaction(pool, client => recordRunLiveInput(client, this.config,
      { spaceId: caller.space_id, userId: caller.instructed_by_user_id! }, input.run_id, channel.delivery.id, input.message,
      { run_id: caller.id, agent_id: caller.agent_id }));
    let state = await liveInputDeliveryState(pool, caller.space_id, input.run_id, saved.message_id);
    for (const deadline = Date.now() + RELAY_CONFIRM_MS; state === "pending" && Date.now() < deadline;) {
      await new Promise(resolve => setTimeout(resolve, 300));
      state = await liveInputDeliveryState(pool, caller.space_id, input.run_id, saved.message_id);
    }
    const failed = state === "not_injected";
    return {
      modelResult: { ok: !failed, run_id: input.run_id, delivery: state,
        ...(state === "pending" || state === "deferred" ? { note: "Accepted; the working Agent takes it at the earliest moment its CLI can." } : {}),
        ...(failed ? { error: "The run ended before it could take the message; delegate again if the requirement still applies." } : {}) },
      summary: { tool_name: call.name, run_id: input.run_id, status: state ?? "unknown", ok: !failed },
    };
  }
}
