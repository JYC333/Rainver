/** Shared shapes of schedule control adapters (`scheduleTargets.ts`). */
import type { OperationActor, ScheduleControlResult, ScheduleSpec } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import type { OperationRegistration } from "../systemActions/operations/types.js";
import type { MonitoringTurn } from "./monitoringAudience.js";

/** Another domain's command whose own steps (resolve, authorize, execute, authorizeResult) an adapter runs in this transaction. */
export type ScheduleDomainCommand =
  | "source.processing.rule.update" | "source.processing.rule.dispatch"
  | "source.goal.pause" | "source.goal.resume" | "source.goal.check" | "source.goal.feedback"
  | "source.channel.update" | "source.channel.scan"
  | "project.monitoring.details.update" | "project.monitoring.state.update" | "project.monitoring.run.start";
export type ScheduleDomainCommands = ReadonlyMap<ScheduleDomainCommand, OperationRegistration>;
export interface ScheduleTargetContext { db: Queryable; config: ServerConfig; actor: OperationActor; turn: MonitoringTurn; commands: ScheduleDomainCommands }
export type ScheduleTargetOperation = "schedule.update" | "schedule.set_status" | "schedule.run_now";
/** `agent_id`: a Source processing rule's Agent from a change or resume on (null: the system one); no other kind takes one. */
export type ScheduleTargetInput = { schedule?: ScheduleSpec; status?: "active" | "paused"; instruction?: string; agent_id?: string | null };
export interface ScheduleCreateInput {
  name: string; prompt?: string; workflow?: { asset_key: string; input?: Record<string, unknown> }; schedule: ScheduleSpec | null; agent_id?: string; in_project?: boolean;
}

export class ScheduleTargetRefusal extends Error {
  constructor(readonly status: 409 | 422, readonly code: string, message: string) {
    super(message);
    this.name = "ScheduleTargetRefusal";
  }
}

export interface ScheduleTargetAdapter {
  /** May an item of this kind be addressed where others read (only the conversation's own Project's items)? */
  readonly shared: boolean;
  /** Does a change or resume of this kind name the Agent it runs with (`agent_id`)? Other kinds refuse one. */
  readonly takesAgent?: boolean;
  prepare(ctx: ScheduleTargetContext, id: string, op: ScheduleTargetOperation, input: ScheduleTargetInput): Promise<void>;
  execute(ctx: ScheduleTargetContext, id: string, op: ScheduleTargetOperation, input: ScheduleTargetInput): Promise<ScheduleControlResult>;
  /**
   * The item is still one this turn may address (the same lookup `prepare` starts with), and nothing else: no state, time
   * or rule precondition. A replay of a stored result asks only this, so a request that already ran is answered again
   * after its one-time slot passed or the item was paused, never run a second time.
   */
  address(ctx: ScheduleTargetContext, id: string): Promise<void>;
  prepareCreate?(ctx: ScheduleTargetContext, input: ScheduleCreateInput): Promise<void>;
  create?(ctx: ScheduleTargetContext, input: ScheduleCreateInput): Promise<ScheduleControlResult>;
  /** Post-commit work the domain command it ran defers (e.g. stopping a paused goal's live Runs); rebuildable. */
  afterCommit?(config: ServerConfig, output: ScheduleControlResult, actor: OperationActor): Promise<void>;
}
