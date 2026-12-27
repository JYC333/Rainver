import type { RuntimeSessionConfigSelection } from "@rainver/protocol";
import { objectValue } from "../routeUtils/common.js";

/**
 * The frozen contract of an Agent Run that organises or backfills work
 * documents. Pure: the Run, context and Host modules ask it what the Run is
 * without importing this module's behaviour.
 */

/** What every job freezes, whoever executes it: which job, and the rules it was asked under. */
export interface FrozenJobAuthority {
  job_id: string;
  method_release: string;
  structure_version: string;
}

/** The one Agent and runtime a job may use, as they were at admission. Never another Agent, Profile or an API provider. */
export interface FrozenAgentAuthority extends FrozenJobAuthority {
  executor: "agent";
  agent_id: string;
  runtime_profile_id: string;
  /** `nativeProfileFingerprint`: runtime, backend, model, Host and installation of that Profile. */
  profile_hash: string;
  /** Of the exact prompt and instruction the Run carries. */
  request_hash: string;
  /**
   * The model chosen for organising, as the runtime's own session option; the only one this Run may use. Null (or
   * absent, on a Run queued before the choice existed) follows the Agent's default.
   */
  agent_model?: RuntimeSessionConfigSelection | null;
}

/** A work-document Run's error when its runtime does not offer or apply the chosen model; nothing was sent. */
export const AGENT_MODEL_REFUSED = "agent_model_refused";

const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

export function frozenJob(value: Record<string, unknown>): value is Record<string, unknown> & FrozenJobAuthority {
  return text(value.job_id) && text(value.method_release) && text(value.structure_version);
}

/** The Run's frozen work-document input, or null for any other Run. */
export function workDocsRunInput(run: { contract_snapshot_json?: unknown }): Record<string, unknown> | null {
  const input = objectValue(objectValue(run.contract_snapshot_json).workflow_input_json).project_work_docs;
  return input === undefined || input === null ? null : objectValue(input);
}

/** Whether a Run is a work-document Run by a chosen Agent: a closed, tool-free turn that only returns its result. */
export function isWorkDocsAgentRun(run: { contract_snapshot_json?: unknown }): boolean {
  return workDocsRunInput(run)?.executor === "agent";
}

function modelSelection(value: unknown): value is RuntimeSessionConfigSelection & { value: string } {
  const item = objectValue(value);
  return text(item.id) && item.type === "select" && item.category === "model" && text(item.value);
}

/** The model a work-document Agent Run was queued on; null for its Agent's default and for any other Run. */
export function workDocsRunModel(run: { contract_snapshot_json?: unknown }): string | null {
  const input = workDocsRunInput(run);
  return input?.executor === "agent" && modelSelection(input.agent_model) ? input.agent_model.value : null;
}

export function frozenAgentAuthority(value: Record<string, unknown> | null): (FrozenAgentAuthority & Record<string, unknown>) | null {
  return value && value.executor === "agent" && frozenJob(value) && text(value.agent_id) && text(value.runtime_profile_id)
    && text(value.profile_hash) && text(value.request_hash)
    && (value.agent_model === undefined || value.agent_model === null || modelSelection(value.agent_model))
    ? value as unknown as FrozenAgentAuthority & Record<string, unknown> : null;
}
