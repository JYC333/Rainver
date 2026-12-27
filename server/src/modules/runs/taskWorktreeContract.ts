import type { LaunchWorkspace } from "@rainver/protocol";

/**
 * The merge whose conflict this Run resolves (ADR 0016 §11):
 * it works in the Task worktree as the merge left it, and is never settled.
 */
export function taskMergeIdOf(run: { contract_snapshot_json?: unknown }): string | null {
  const contract = run.contract_snapshot_json;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) return null;
  const mergeId = (contract as Record<string, unknown>).task_merge_id;
  return typeof mergeId === "string" && mergeId.length > 0 ? mergeId : null;
}

export interface TaskWorktreeRun {
  execution_workspace?: import("@rainver/protocol").ExecutionWorkspaceRef;
  execution_workspace_location?:LaunchWorkspace;
  contract_snapshot_json?: unknown;
  run_type?: string | null;
  required_sandbox_level?: string | null;
}

/**
 * The Task a Run executes, when it is an execution Run that may write: its
 * contract came from a Task, it is an `agent` Run (not `planning`), and its
 * workspace is not `read_only` — the same line `dispatchIsolation` draws.
 */
export function executionTaskId(run: TaskWorktreeRun): string | null {
  if (run.run_type !== "agent" || run.required_sandbox_level === "read_only") return null;
  const contract = run.contract_snapshot_json;
  if (!contract || typeof contract !== "object" || Array.isArray(contract)) return null;
  const source = (contract as Record<string, unknown>).source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return null;
  const { kind, id } = source as Record<string, unknown>;
  return kind === "task" && typeof id === "string" && id.length > 0 ? id : null;
}
