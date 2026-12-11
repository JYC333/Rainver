import { RunContractSourceKindSchema, type RunContractSourceKind } from "@rainver/protocol";
export type { RunContractSourceKind } from "@rainver/protocol";

const RUN_CONTRACT_VERSION = "run_contract.v1" as const;

export interface RunContractSource {
  kind: RunContractSourceKind;
  id: string | null;
}

export interface RunGitSnapshot {
  source: "workspace_location" | "managed_workspace" | "unavailable";
  workspace_location_id: string | null;
  branch: string | null;
  commit_sha: string | null;
  dirty: boolean | null;
  execution_ready: boolean;
  observed_at: string;
}

export interface RunBudgetSource {
  source: RunContractSource;
  /** Higher values win when a source explicitly declares precedence. */
  precedence?: number | null;
  max_runs?: number | null;
  max_attempts?: number | null;
  max_cost?: number | null;
  max_duration_seconds?: number | null;
}

interface EffectiveRunBudget {
  max_runs: number | null;
  max_attempts: number | null;
  max_cost: number | null;
  max_duration_seconds: number | null;
}

interface RunBudgetResolution {
  mode: "explicit_precedence" | "strictest_of_all" | "none";
  selected_source_by_dimension: Record<keyof EffectiveRunBudget, RunContractSource | null>;
  declared_precedence_by_source: Array<{
    source: RunContractSource;
    precedence: number;
  }>;
}

export interface RunContractSnapshotInput {
  source: RunContractSource;
  project_id?: string | null;
  project_folder_id?: string | null;
  acceptance_criteria_json?: unknown;
  definition_of_done?: string | null;
  required_outputs_json?: unknown;
  structured_output_json?: unknown;
  risk_level?: string | null;
  agent_constraints?: {
    agent_version_id: string;
    risk_level: "low" | "medium" | "high" | "critical";
    max_run_time_seconds: number;
  } | null;
  max_runs?: number | null;
  max_attempts?: number | null;
  max_cost?: number | null;
  max_duration_seconds?: number | null;
  budget_precedence?: number | null;
  budget_sources?: RunBudgetSource[];
  workflow_input_json?: unknown;
  upstream_inputs_json?: unknown;
  attachment_manifest_json?: unknown;
  route_hints_json?: unknown;
  /** Server-owned policy facts captured by trusted internal run creators. */
  policy_context_json?: unknown;
  /**
   * What Source post-processing actually rendered into this Run's instruction (`sources/postProcessing/service.ts`):
   * the batch's Source items and evidence, the extracted text read with each body's digest, the connection and the
   * retrieval context's objects. Frozen by that writer alone; the model channel derives the Run text's closure from it.
   */
  source_post_processing_inputs_json?: unknown;
  /** Immutable Git facts captured when this conversation Run was admitted. */
  git_snapshot?: RunGitSnapshot | null;
  /**
   * The Task merge whose conflict this Run resolves (ADR 0016 §11): it works
   * in the Task worktree as the merge left it and is never settled.
   */
  task_merge_id?: string | null;
  /**
   * `read`: the Run may read its workspace and must not write it — a review.
   * New delegations record either explicit value; older Runs and ordinary
   * Run producers without a declaration retain their existing write default.
   * Execution resolves it to `required_sandbox_level = read_only`
   * (`resolveSandboxLevelForRuntime`) and refuses a Host that cannot enforce it.
   */
  workspace_access?: "read" | "write" | null;
  execution_workspace_version?: 1;
  workspace_integration_id?: string;
  workspace_integration_attempt_id?: string;
  /** The saved batch a native integration continuation is authorized to change. */
  workspace_merge_change_set_id?: string;
}

interface RunContractSnapshot {
  contract_version: typeof RUN_CONTRACT_VERSION;
  source: RunContractSource;
  project_id: string | null;
  project_folder_id: string | null;
  acceptance_criteria_json: unknown;
  definition_of_done: string | null;
  required_outputs_json: unknown;
  structured_output_json: unknown;
  risk_level: string | null;
  agent_constraints: RunContractSnapshotInput["agent_constraints"];
  max_runs: number | null;
  max_attempts: number | null;
  max_cost: number | null;
  max_duration_seconds: number | null;
  budget_sources: RunBudgetSource[];
  effective_budget: EffectiveRunBudget;
  budget_resolution: RunBudgetResolution;
  workflow_input_json: unknown;
  upstream_inputs_json: unknown;
  attachment_manifest_json: unknown;
  route_hints_json: unknown;
  policy_context_json: unknown;
  source_post_processing_inputs_json?: unknown;
  git_snapshot: RunGitSnapshot | null;
  task_merge_id?: string;
  workspace_access?: "read" | "write";
  execution_workspace_version?: 1;
  workspace_integration_id?: string;
  workspace_integration_attempt_id?: string;
  workspace_merge_change_set_id?: string;
  created_at: string;
}

export function createRunContractSnapshot(
  input: RunContractSnapshotInput | undefined,
  createdAt: string,
): RunContractSnapshot {
  const source = input?.source ?? { kind: "direct" as const, id: null };
  const budgetSources = normalizeBudgetSources(input, source);
  const budget = resolveBudget(budgetSources);
  // Preserve declared budget metadata for audit, but an AgentVersion's legacy
  // duration is no longer an execution budget.
  const effectiveBudget = budget.effective;
  const recordedBudgetSources = budget.sources;
  const budgetResolution = budget.resolution;
  return {
    contract_version: RUN_CONTRACT_VERSION,
    source: {
      kind: source.kind,
      id: source.id ?? null,
    },
    project_id: input?.project_id ?? null,
    project_folder_id: input?.project_folder_id ?? null,
    acceptance_criteria_json: cloneJson(input?.acceptance_criteria_json),
    definition_of_done: input?.definition_of_done ?? null,
    required_outputs_json: cloneJson(input?.required_outputs_json),
    structured_output_json: cloneJson(input?.structured_output_json),
    risk_level: stricterRiskLevel(input?.risk_level, input?.agent_constraints?.risk_level),
    agent_constraints: input?.agent_constraints ? { ...input.agent_constraints } : null,
    max_runs: effectiveBudget.max_runs,
    max_attempts: effectiveBudget.max_attempts,
    max_cost: effectiveBudget.max_cost,
    max_duration_seconds: effectiveBudget.max_duration_seconds,
    budget_sources: recordedBudgetSources,
    effective_budget: effectiveBudget,
    budget_resolution: budgetResolution,
    workflow_input_json: cloneJson(input?.workflow_input_json),
    upstream_inputs_json: cloneJson(input?.upstream_inputs_json),
    attachment_manifest_json: cloneJson(input?.attachment_manifest_json),
    route_hints_json: cloneJson(input?.route_hints_json),
    policy_context_json: cloneJson(input?.policy_context_json),
    ...(input?.source_post_processing_inputs_json !== undefined
      ? { source_post_processing_inputs_json: cloneJson(input.source_post_processing_inputs_json) } : {}),
    git_snapshot: input?.git_snapshot ? cloneJson(input.git_snapshot) as RunGitSnapshot : null,
    ...(input?.workspace_integration_id?{workspace_integration_id:input.workspace_integration_id,workspace_integration_attempt_id:input.workspace_integration_attempt_id}:{}),
    ...(input?.workspace_merge_change_set_id?{workspace_merge_change_set_id:input.workspace_merge_change_set_id}:{}),
    ...(input?.execution_workspace_version===1?{execution_workspace_version:1 as const}:{}),
    ...(input?.task_merge_id ? { task_merge_id: input.task_merge_id } : {}),
    ...(input?.workspace_access === "read" || input?.workspace_access === "write"
      ? { workspace_access: input.workspace_access } : {}),
    created_at: createdAt,
  };
}

/**
 * A Run's workspace access from its immutable contract: `read` for a review
 * that must not write its workspace, `write` (the default) otherwise.
 */
export function contractWorkspaceAccess(value: unknown): "read" | "write" {
  return contractRecord(value).workspace_access === "read" ? "read" : "write";
}

export function contractRecord(value: unknown): Partial<RunContractSnapshot> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Partial<RunContractSnapshot>;
}

export function contractRouteHints(value: unknown): unknown {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
  if (!record) return null;
  return record.route_hints_json ?? record.route_hints ?? null;
}

/** Shared by every admission path (`PgTaskRepository.createTaskRun`, both branches) that reads a Task's `policy_json.budget_sources`. */
export function budgetSourcesFromPolicy(value: unknown): RunBudgetSource[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is RunBudgetSource => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const source = (item as { source?: unknown }).source;
    if (!source || typeof source !== "object" || Array.isArray(source)) return false;
    const kind = (source as { kind?: unknown }).kind;
    return kind === "direct"
      || kind === "task"
      || kind === "automation"
      || kind === "workflow"
      || kind === "delegation"
      || kind === "plan"
      || kind === "agent_version";
  });
}

const RISK_LEVEL_ORDER = ["low", "medium", "high", "critical"] as const;

function stricterRiskLevel(left: string | null | undefined, right: string | null | undefined): string | null {
  if (!left) return right ?? null;
  if (!right) return left;
  const leftIndex = RISK_LEVEL_ORDER.indexOf(left as typeof RISK_LEVEL_ORDER[number]);
  const rightIndex = RISK_LEVEL_ORDER.indexOf(right as typeof RISK_LEVEL_ORDER[number]);
  if (leftIndex < 0 || rightIndex < 0) return "critical";
  return RISK_LEVEL_ORDER[Math.max(leftIndex, rightIndex)]!;
}

function cloneJson(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveIntegerOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

const BUDGET_DIMENSIONS: Array<keyof EffectiveRunBudget> = [
  "max_runs",
  "max_attempts",
  "max_cost",
  "max_duration_seconds",
];

function normalizeBudgetSources(
  input: RunContractSnapshotInput | undefined,
  source: RunContractSource,
): RunBudgetSource[] {
  const explicit = Array.isArray(input?.budget_sources)
    ? input!.budget_sources.map((item) => normalizeBudgetSource(item)).filter(Boolean) as RunBudgetSource[]
    : [];
  // Callers may still provide the source and flat budget fields. Treat those
  // fields as one source so task, automation, and workflow creation get the
  // same deterministic resolution and audit metadata.
  const legacy: RunBudgetSource = {
    source: { kind: source.kind, id: source.id ?? null },
    precedence: normalizeBudgetPrecedence(input?.budget_precedence),
    max_runs: positiveIntegerOrNull(input?.max_runs),
    max_attempts: positiveIntegerOrNull(input?.max_attempts),
    max_cost: nonNegativeNumberOrNull(input?.max_cost),
    max_duration_seconds: positiveNumberOrNull(input?.max_duration_seconds),
  };
  const hasLegacyValue = BUDGET_DIMENSIONS.some((dimension) => legacy[dimension] !== null && legacy[dimension] !== undefined);
  if (explicit.length === 0) return hasLegacyValue ? [legacy] : [];
  if (!hasLegacyValue) return explicit;
  return [legacy, ...explicit];
}

function normalizeBudgetPrecedence(value: number | null | undefined): number | null {
  const precedence = finiteNumberOrNull(value);
  return precedence === null ? null : Math.max(0, Math.floor(precedence));
}

function normalizeBudgetSource(input: RunBudgetSource): RunBudgetSource | null {
  if (!input || !input.source || !isSourceKind(input.source.kind)) return null;
  return {
    source: { kind: input.source.kind, id: input.source.id ?? null },
    precedence: normalizeBudgetPrecedence(input.precedence),
    max_runs: positiveIntegerOrNull(input.max_runs),
    max_attempts: positiveIntegerOrNull(input.max_attempts),
    max_cost: nonNegativeNumberOrNull(input.max_cost),
    max_duration_seconds: positiveNumberOrNull(input.max_duration_seconds),
  };
}

export function resolveBudgetSources(sources: RunBudgetSource[]): {
  sources: RunBudgetSource[];
  effective: EffectiveRunBudget;
  resolution: RunBudgetResolution;
} {
  return resolveBudget(
    sources.map((source) => normalizeBudgetSource(source)).filter(Boolean) as RunBudgetSource[],
  );
}

export function highestPrecedenceBudgetSources(candidates: RunBudgetSource[]): RunBudgetSource[] {
  let highest: number | null = null;
  for (const { precedence } of candidates) {
    if (precedence != null && (highest === null || precedence > highest)) highest = precedence;
  }
  return highest === null ? candidates : candidates.filter((source) => source.precedence === highest);
}

function resolveBudget(sources: RunBudgetSource[]): {
  sources: RunBudgetSource[];
  effective: EffectiveRunBudget;
  resolution: RunBudgetResolution;
} {
  const declaredPrecedence = sources
    .filter((source) => source.precedence !== null && source.precedence !== undefined)
    .map((source) => ({ source: source.source, precedence: source.precedence as number }));
  const hasExplicitPrecedence = declaredPrecedence.length > 0;
  const effective = {} as EffectiveRunBudget;
  const selected = {} as Record<keyof EffectiveRunBudget, RunContractSource | null>;
  for (const dimension of BUDGET_DIMENSIONS) {
    const candidates = sources.filter((source) => source[dimension] !== null && source[dimension] !== undefined);
    if (candidates.length === 0) {
      effective[dimension] = null;
      selected[dimension] = null;
      continue;
    }
    const eligible = highestPrecedenceBudgetSources(candidates);
    // Caps are always strictest within the selected precedence tier. This
    // makes ties deterministic and prevents a second carrier from widening a
    // budget that the owner explicitly set.
    const winner = eligible.reduce((current, candidate) =>
      (candidate[dimension] as number) < (current[dimension] as number) ? candidate : current,
    );
    effective[dimension] = winner[dimension] as number;
    selected[dimension] = winner.source;
  }
  return {
    sources,
    effective,
    resolution: {
      mode: sources.length === 0 ? "none" : hasExplicitPrecedence ? "explicit_precedence" : "strictest_of_all",
      selected_source_by_dimension: selected,
      declared_precedence_by_source: declaredPrecedence,
    },
  };
}

function isSourceKind(value: unknown): value is RunContractSourceKind {
  // AgentVersion provenance is readable, but was never an admitted budget source.
  return RunContractSourceKindSchema.exclude(["agent_version"]).safeParse(value).success;
}

function nonNegativeNumberOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function positiveNumberOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}
