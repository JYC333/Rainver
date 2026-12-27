import { isRunOutputCheck, KNOWN_VERIFIER_TYPES } from "./requiredOutputs.js";
import {redactEvidenceText} from '../evidenceRedaction.js';
import {verificationCommandArgv} from './commandArgv.js';
import { createHash } from "node:crypto";
import { basename, isAbsolute, } from "node:path";
import type { RunMaterializationItemSummary } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import type { RunRecord } from "../repository.js";
import {
  VERIFICATION_ENGINE_VERSION,
  type ValidationRecipePlan,
  type VerificationDeclaration,
  type VerificationInput,
  type VerificationResultRecord,
  type VerificationStatus,
  type VerificationSummary,
  type VerifierType,
  type EvaluationVerificationResult,
  type VerificationTarget,
} from "./types.js";
import { PgVerificationRepository, type VerificationPlanReader } from "./repository.js";
import type { Queryable } from "../runRepositoryTypes.js";
import type { CliExecutionResult } from "../localCliExecution.js";
import { HostCommandVerificationExecutor } from "./hostCommandExecutor.js";
import { arrayValue, finiteNumber, nonBlankString, objectValue } from "../../routeUtils/values.js";

const MAX_COMMAND_TIMEOUT_SECONDS = 300;
/** The verifiers whose answer comes from the workspace's git state. */
const GIT_BACKED_VERIFIERS = new Set(["file_changed", "diff_scope", "no_forbidden_change"]);
const POST_MATERIALIZATION_VERIFIER_TYPES = new Set([
  "artifact_exists",
  "proposal_created",
]);

interface RawVerificationResult {
  verifier_type: string;
  key: string;
  status: VerificationStatus;
  summary: string;
  evidence_refs_json: Record<string, unknown>;
  details_json: Record<string, unknown>;
  started_at: string;
  completed_at: string;
}

interface ChangedFiles {
  paths: string[];
  error: string | null;
  unanswered?: true;
}

/**
 * No answer from the Host is not an answer. `waiting`: the command keeps its
 * identity, and asking for it again yields the one result it has or will have.
 * `lost`: whether it ran, ended or is still running cannot be learned.
 */
export type UnansweredCommand = "waiting" | "lost";
export type VerificationCommandResult = CliExecutionResult & { unanswered?: UnansweredCommand };
export interface VerificationCommandExecutor {
  /** With `commandId` the Host runs the command at most once, however often it is asked for it. */
  run(input: { runId: string; target: VerificationTarget; command: string[]; timeoutSeconds: number; commandId?: string }): Promise<VerificationCommandResult>;
}

export class PgVerificationEngine {
  /** See `verifyTaskWorkspace`. */
  verifyTaskWorkspace(input: WorkspaceVerificationInput): Promise<WorkspaceVerificationOutcome> {
    return verifyTaskWorkspace(this.planReader, this.commandExecutor, input);
  }

  private readonly planReader: VerificationPlanReader;
  private readonly resultRepository: PgVerificationRepository;

  constructor(
    db: Queryable,
    planReader: VerificationPlanReader = new PgVerificationRepository(db),
    private readonly commandExecutor?: VerificationCommandExecutor,
  ) {
    this.planReader = planReader;
    this.resultRepository = planReader instanceof PgVerificationRepository
      ? planReader
      : new PgVerificationRepository(db);
  }

  static fromConfig(config: ServerConfig): PgVerificationEngine {
    if (!config.databaseUrl) throw new Error("Verification engine requires SERVER_DATABASE_URL");
    return new PgVerificationEngine(
      getDbPool(config.databaseUrl),
      undefined,
      new HostCommandVerificationExecutor(),
    );
  }

  async verify(
    input: VerificationInput,
    phase: "all" | "pre_materialization" | "post_materialization" = "all",
  ): Promise<VerificationResultRecord[]> {
    const plan = await this.planReader.getPlan(input.run, {
      include_folder_defaults: objectValue(objectValue(input.run.model_override_json).chat_turn).schema_version !== "chat_turn.v1",
    });
    const declarations = buildVerificationDeclarations(
      input.run,
      plan,
      input.materialization_items,
    ).filter((declaration) => {
      if(input.workspace_publication_pending&&WORKSPACE_VERIFIER_TYPES.has(declaration.verifier_type))return false;
      const postMaterialization =
        POST_MATERIALIZATION_VERIFIER_TYPES.has(declaration.verifier_type)
        || declaration.key.startsWith("code_patch:");
      if (phase === "all") return true;
      return phase === "post_materialization"
        ? postMaterialization
        : !postMaterialization;
    });
    if (declarations.length === 0) return [];

    // Only when a declaration actually asks about changed files. Every Run
    // names a host workspace; sending `git diff` and `git status` for every
    // acceptance criterion would spawn them on a paired machine too.
    const needsChangedFiles = declarations.some((declaration) => GIT_BACKED_VERIFIERS.has(declaration.verifier_type));
    const changed = needsChangedFiles
      ? await changedFiles(input.run.id, input.execution_target, input.base_commit_sha, this.commandExecutor)
      : { paths: [], error: null };
    const rawResults: RawVerificationResult[] = [];
    for (const declaration of declarations) {
      rawResults.push(await evaluateDeclaration(input, declaration, changed, this.commandExecutor));
    }
    const results = aggregateResults(rawResults);
    return this.resultRepository.upsertResults(input.run.space_id, input.run.id, results);
  }
}

/** What a merge can ask of a Task worktree: the checks that read the workspace, not a Run's outputs. */
const WORKSPACE_VERIFIER_TYPES = new Set([
  "command", "test", "lint", "typecheck", "file_exists", "file_changed", "diff_scope", "no_forbidden_change", "recipe_ref",
]);

export interface WorkspaceVerificationCheck {
  verifier_type: string;
  key: string;
  status: VerificationStatus;
  summary: string;
  /** Private bounded command output for the assigned repair, excluded from progress. */
  diagnostics?: string;
  /** This engine passed it earlier for the same bound tree, configuration and environment; it was not run again. */
  reused?: true;
}

export interface WorkspaceVerificationOutcome {
  level?: 'project' | 'basic';
  /** `not_required` when the Task declares no check a workspace can answer;
   * `plan_changed` when the declarations are not `approved_plan`, so nothing was run. */
  status: "passed" | "failed" | "not_required" | "plan_changed";
  checks: WorkspaceVerificationCheck[];
  /** Which declarations these checks answered; compare with `workspaceVerificationPlan`. */
  plan?: string;
  /** `unattended` only: a check has no result yet (`failed` says no more than that nothing passed here). */
  unanswered?: UnansweredCommand;
  /** `unattended` only: the Host stopped a command at its time limit. */
  timed_out?: true;
}

/**
 * Command results this engine already produced for the exact tree and
 * environment being verified. The caller owns that binding and proves it before
 * passing anything here; the engine only decides which commands it covers.
 */
export interface WorkspaceVerificationReuse {
  /** Fingerprints of the commands that passed, in the order they ran. */
  passed: readonly string[];
  /** The candidate worktree they ran in still stands, with what they left in it. */
  same_worktree: boolean;
  /** Before a command runs, with those already passed: from here on it may have changed the worktree. */
  begin?: (passed: string[], command: string) => Promise<void>;
  /** Each time the unbroken run of passed commands grows, so an interruption resumes there. */
  record?: (passed: string[]) => Promise<void>;
  /** The identity under which the Host runs this command once; the same position in the same candidate always gets the same. */
  command_id?: (position: number, command: string) => string;
}

export interface WorkspaceVerificationInput {
  run: RunRecord;
  target: VerificationTarget;
  base_commit_sha: string;
  include_diagnostics?: boolean;
  /** Nobody reviews the result before it is published: a declared command is
   * required (file and git checks alone answer `not_required`), and the first
   * check that does not pass ends the round, because nothing after it can
   * change the answer. Checks left out are reported as skipped. */
  unattended?: boolean;
  reuse?: WorkspaceVerificationReuse;
  /** The `workspaceVerificationPlan` the caller decided on. The declarations
   * actually read must equal it before anything reaches the Host. */
  approved_plan?: string;
}

const COMMAND_VERIFIERS = new Set(["command", "test", "lint", "typecheck"]);

async function workspaceDeclarations(planReader: VerificationPlanReader, run: RunRecord): Promise<VerificationDeclaration[]> {
  return buildVerificationDeclarations(run, await planReader.getPlan(run), [])
    .filter((declaration) => WORKSPACE_VERIFIER_TYPES.has(declaration.verifier_type));
}

/** Whether the configuration declares a command that can judge a merged tree. File and git checks alone cannot. */
export async function declaresWorkspaceCommand(planReader: VerificationPlanReader, run: RunRecord): Promise<boolean> {
  return declaresCommand(await workspaceDeclarations(planReader, run));
}

function declaresCommand(declarations: readonly VerificationDeclaration[]): boolean {
  return declarations.some((declaration) => COMMAND_VERIFIERS.has(declaration.verifier_type) && declaration.config.command !== undefined);
}

/**
 * Identifies the effective declarations as they stand now: every workspace
 * check with its configuration, in order. A passed outcome is evidence for a
 * publication only while this still equals its `plan`.
 */
export async function workspaceVerificationPlan(planReader: VerificationPlanReader, run: RunRecord): Promise<string> {
  return planFingerprint(await workspaceDeclarations(planReader, run));
}

function planFingerprint(declarations: readonly VerificationDeclaration[]): string {
  return createHash("sha256").update(stableJson(declarations.map(declarationFingerprint))).digest("hex");
}

function declarationFingerprint(declaration: VerificationDeclaration): string {
  return createHash("sha256")
    .update(stableJson([VERIFICATION_ENGINE_VERSION, declaration.verifier_type, declaration.config]))
    .digest("hex");
}

/**
 * How many leading commands earlier results cover. Commands run in order in one
 * worktree and a later one may need what an earlier one built, so only an
 * unbroken leading run is reusable, and in a fresh worktree only the complete,
 * unchanged list: then nothing is left that could miss the skipped output.
 */
function reusableCommands(commands: readonly string[], reuse: WorkspaceVerificationReuse | undefined): number {
  if (!reuse) return 0;
  let covered = 0;
  while (covered < commands.length && commands[covered] === reuse.passed[covered]) covered += 1;
  return reuse.same_worktree || (covered === commands.length && covered === reuse.passed.length) ? covered : 0;
}

/** One reading of the declarations: their plan and, in order, the fingerprints and kinds of their commands. */
export async function workspaceVerificationCommands(planReader: VerificationPlanReader, run: RunRecord): Promise<{ plan: string; commands: string[]; kinds: string[] }> {
  const declarations = await workspaceDeclarations(planReader, run), commands = declarations.filter((declaration) => COMMAND_VERIFIERS.has(declaration.verifier_type));
  return { plan: planFingerprint(declarations), commands: commands.map(declarationFingerprint), kinds: commands.map((declaration) => declaration.verifier_type) };
}

/**
 * The Task's declared verification, asked again of its worktree after the
 * merge rebased it onto the main branch (ADR 0016 §11) — the gate the main
 * branch moves on. Declared the way a Run's are (its contract and the Folder's
 * recipe, from the Task's last execution Run), but only the checks a workspace
 * can answer, and recorded on the merge rather than on that Run: the Run's own
 * verification already happened, and this is a different question about a
 * different tree. Git-backed checks compare against `base_commit_sha`, the
 * main branch the Task commit now sits on.
 *
 * With `reuse`, commands already passed for the same bound subject are not run
 * again; file and git checks always are. In a fresh worktree a required file
 * may be missing only because the command that builds it was not repeated, so
 * that failure alone runs everything afresh. Nothing else is repeated: the
 * worktree the commands ran in still holds their output, and git checks read
 * the tree as it was before any command.
 */
export async function verifyTaskWorkspace(
  planReader: VerificationPlanReader,
  commandExecutor: VerificationCommandExecutor | undefined,
  input: WorkspaceVerificationInput,
): Promise<WorkspaceVerificationOutcome> {
  const declarations = await workspaceDeclarations(planReader, input.run);
  if (input.approved_plan !== undefined && planFingerprint(declarations) !== input.approved_plan) return { status: "plan_changed", checks: [] };
  if (declarations.length === 0 || (input.unattended && !declaresCommand(declarations))) return { status: "not_required", checks: [] };
  const verificationInput: VerificationInput = {
    run: input.run,
    execution_target: input.target,
    base_commit_sha: input.base_commit_sha,
    output_json: null,
    materialization_items: [],
  };
  const changed = declarations.some((declaration) => GIT_BACKED_VERIFIERS.has(declaration.verifier_type))
    ? await changedFiles(input.run.id, input.target, input.base_commit_sha, commandExecutor)
    : { paths: [], error: null };
  // Nothing ran yet, and reading changes nothing: ask again later.
  if (input.unattended && changed.unanswered) return { status: "failed", checks: [], plan: planFingerprint(declarations), unanswered: "waiting" };
  const checks: WorkspaceVerificationCheck[] = [];
  const commands = declarations.filter((declaration) => COMMAND_VERIFIERS.has(declaration.verifier_type));
  const fingerprints = commands.map(declarationFingerprint);
  const covered = reusableCommands(fingerprints, input.reuse);
  let unbroken = covered;
  let unanswered: UnansweredCommand | undefined, timedOut = false;
  for (const declaration of declarations) {
    if (input.unattended && checks.some((check) => check.status !== "passed")) {
      checks.push({ verifier_type: declaration.verifier_type, key: declaration.key, status: "skipped", summary: `${declaration.verifier_type} was not run because an earlier check did not pass.` });
      continue;
    }
    const position = commands.indexOf(declaration);
    if (position >= 0 && position < covered) {
      checks.push({ verifier_type: declaration.verifier_type, key: declaration.key, status: "passed", summary: `${declaration.verifier_type} command passed earlier for this exact tree and environment.`, reused: true });
      continue;
    }
    if (position >= 0) await input.reuse?.begin?.(fingerprints.slice(0, unbroken), fingerprints[position]!);
    const commandId = position >= 0 ? input.reuse?.command_id?.(position, fingerprints[position]!) : undefined;
    const executor = commandId && commandExecutor ? { run: (command: Parameters<VerificationCommandExecutor["run"]>[0]) => commandExecutor.run({ ...command, commandId }) } : commandExecutor;
    const result = await evaluateDeclaration(verificationInput, declaration, changed, executor);
    if (input.unattended) {
      if (result.details_json.unanswered === "waiting" || result.details_json.unanswered === "lost") unanswered = result.details_json.unanswered;
      if (position >= 0 && result.details_json.timed_out === true) timedOut = true;
    }
    if (position >= 0 && position === unbroken && result.status === "passed") {
      unbroken += 1;
      await input.reuse?.record?.(fingerprints.slice(0, unbroken));
    }
    checks.push({ verifier_type: result.verifier_type, key: result.key, status: result.status, summary: result.summary, ...(input.include_diagnostics&&typeof result.details_json.command_diagnostics==='string'?{diagnostics:result.details_json.command_diagnostics}:{}) });
  }
  // A skipped check (a missing recipe) is not a pass: the gate is what the
  // Task declared, and a check that could not run did not say yes.
  const passed = checks.every((check) => check.status === "passed");
  const missingOutput = covered > 0 && !input.reuse!.same_worktree
    && checks.some((check) => check.verifier_type === "file_exists" && check.status === "failed");
  if (missingOutput) return verifyTaskWorkspace(planReader, commandExecutor, { ...input, reuse: { ...input.reuse!, passed: [] } });
  return { status: passed ? "passed" : "failed", checks, plan: planFingerprint(declarations), ...(unanswered ? { unanswered } : {}), ...(timedOut && !unanswered ? { timed_out: true as const } : {}) };
}

export function buildVerificationDeclarations(
  run: Pick<RunRecord, "contract_snapshot_json" | "output_json">,
  plan: ValidationRecipePlan,
  materializationItems: RunMaterializationItemSummary[],
): VerificationDeclaration[] {
  const declarations: VerificationDeclaration[] = [];
  const contract = objectValue(run.contract_snapshot_json);
  const acceptance = objectValue(contract.acceptance_criteria_json);
  const routeHints = objectValue(contract.route_hints_json);

  addCheckList(declarations, contract.acceptance_criteria_json);
  addCheckList(declarations, acceptance.checks ?? acceptance.verifiers ?? acceptance.validation);
  addCheckList(declarations, routeHints.verification ?? routeHints.verifications);
  addCommandList(declarations, plan.commands, undefined, plan.timeout_seconds);
  if (plan.merge_commands) {
    addCommandList(declarations, plan.merge_commands, "command");
    if (Array.isArray(plan.forbidden_paths) && plan.forbidden_paths.length) {
      addDeclaration(declarations, "no_forbidden_change", "merge:forbidden_paths", { forbidden_paths: plan.forbidden_paths });
    }
  }

  if (!hasExecutableCommandDeclarations(declarations)) {
    addCommandList(declarations, plan.profile_test_commands, "test");
    addCommandList(declarations, plan.profile_build_commands, "command");
  }
  addRequiredCheckList(declarations, plan.required_checks);
  addCheckList(declarations, plan.artifact_expectations);
  addCheckList(declarations, runRequiredOutputs(contract));
  for (const recipeRef of plan.missing_recipe_refs ?? []) {
    addDeclaration(declarations, "recipe_ref", `recipe_ref:${recipeRef}`, {
      recipe_ref: recipeRef,
    });
  }

  const hasCollectedPatch = materializationItems.some(
    (item) => item.kind === "code_patch" && (item.status === "succeeded" || item.status === "warning"),
  );
  if (hasCollectedPatch) {
    addDeclaration(declarations, "file_changed", "code_patch:file_changed", { path: "*" });
    addDeclaration(declarations, "no_forbidden_change", "code_patch:no_forbidden_change", {
      forbidden_paths: plan.forbidden_paths,
    });
  }

  return dedupeDeclarations(declarations);
}

export function hasDeclaredVerificationChecks(
  run: Pick<RunRecord, "contract_snapshot_json" | "output_json">,
): boolean {
  const contract = objectValue(run.contract_snapshot_json);
  const acceptance = objectValue(contract.acceptance_criteria_json);
  const routeHints = objectValue(contract.route_hints_json);
  // The same parse `buildVerificationDeclarations` runs on the contract, so
  // "declared" means "would build a check": a list of prose criteria builds
  // none, and a successful Run must not be recorded as missing a verification
  // nothing could have run.
  const declarations: VerificationDeclaration[] = [];
  addCheckList(declarations, contract.acceptance_criteria_json);
  addCheckList(declarations, acceptance.checks ?? acceptance.verifiers ?? acceptance.validation);
  addCheckList(declarations, routeHints.verification ?? routeHints.verifications);
  addCheckList(declarations, runRequiredOutputs(contract));
  return declarations.length > 0
    || stringArray(routeHints.verification_recipe_refs).length > 0
    || hasCollectedPatchInOutput(run.output_json);
}

export function summarizeVerificationResults(
  results: Array<Pick<VerificationResultRecord, "verifier_type" | "status" | "summary">>,
): VerificationSummary {
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const skipped = results.filter((result) => result.status === "skipped").length;
  const errors = results.filter((result) => result.status === "error").length;
  const declared = results.length > 0;
  return {
    declared,
    status: !declared
      ? "not_required"
      : failed > 0 || errors > 0
        ? "failed"
        : skipped > 0
          ? "incomplete"
          : "passed",
    total: results.length,
    passed,
    failed,
    skipped,
    errors,
    results: results.map((result) => ({
      verifier_type: result.verifier_type,
      status: result.status,
      summary: result.summary,
    })),
  };
}

/**
 * Runs the output-only subset of verification_engine.v1 against an evaluation
 * fixture. Evaluation jobs intentionally do not accept arbitrary shell or
 * connector execution; they reuse the same schema verifier as run
 * finalization and keep the fixture side read-only/mock.
 */
export function verifyEvaluationOutput(outputJson: unknown, recipe: Record<string, unknown>): EvaluationVerificationResult {
  const checks = Array.isArray(recipe.checks) ? recipe.checks : [];
  const results = checks.map((check, index) => {
    const declaration = objectValue(check);
    const type = nonBlankString(declaration.type ?? declaration.verifier_type) ?? "";
    if (type === "output_schema") {
      const result = schemaResult(outputJson, declaration.schema, "Output schema passed.", "Output schema failed.");
      return {
        type,
        status: result.status,
        summary: result.summary ?? `output_schema check ${index + 1} completed.`,
        details: objectValue(result.details_json),
      };
    }
    if (type === "exact_json") {
      const expected = declaration.value;
      const passed = stableJson(outputJson) === stableJson(expected);
      return {
        type,
        status: passed ? "passed" as const : "failed" as const,
        summary: passed ? "Output matched the exact JSON expectation." : "Output differed from the exact JSON expectation.",
        details: { expected },
      };
    }
    return {
      type: type || "unknown",
      status: "error" as const,
      summary: type ? `Evaluation verifier '${type}' is not available for fixture execution.` : "Evaluation verifier type is required.",
      details: { implementation_status: "unsupported_in_fixture_executor" },
    };
  });
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => result.status === "failed").length;
  const total = results.length;
  return {
    status: total === 0
      ? "error"
      : results.some((result) => result.status === "error")
        ? "error"
        : failed > 0
          ? "failed"
          : "passed",
    score: total === 0 ? 0 : passed / total,
    total,
    passed,
    failed,
    checks: results,
  };
}

function addCheckList(declarations: VerificationDeclaration[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) addCheck(declarations, item);
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.checks)) {
      addCheckList(declarations, record.checks);
    } else if (record.verifier_type || record.type || record.kind) {
      addCheck(declarations, record);
    }
  }
}

function addRequiredCheckList(declarations: VerificationDeclaration[], value: unknown): void {
  if (!Array.isArray(value)) {
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      for (const type of ["command", "test", "lint", "typecheck", "file_exists", "file_changed", "diff_scope", "artifact_exists", "artifact_schema", "output_schema", "proposal_created", "no_forbidden_change"]) {
        if (record[type] === true) {
          addCheck(declarations, { type });
        }
      }
    }
    addCheckList(declarations, value);
    return;
  }
  for (const item of value) {
    const type = typeof item === "string"
      ? item.split(":", 1)[0]
      : item && typeof item === "object" && !Array.isArray(item)
        ? nonBlankString((item as Record<string, unknown>).verifier_type)
          ?? nonBlankString((item as Record<string, unknown>).type)
          ?? nonBlankString((item as Record<string, unknown>).kind)
        : null;
    if (type && ["command", "test", "lint", "typecheck"].includes(type)
      && declarations.some((declaration) => declaration.verifier_type === type && declaration.config.command !== undefined)) {
      continue;
    }
    addCheck(declarations, item);
  }
}

function addCheck(declarations: VerificationDeclaration[], value: unknown): void {
  if (typeof value === "string") {
    const [type, ...rest] = value.split(":");
    if (KNOWN_VERIFIER_TYPES.has(type)) {
      addDeclaration(declarations, type, `check:${value}`, rest.length > 0 ? { value: rest.join(":") } : {});
    }
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const type = nonBlankString(record.verifier_type) ?? nonBlankString(record.type) ?? nonBlankString(record.kind);
  if (!type) return;
  const config = { ...record };
  delete config.verifier_type;
  delete config.type;
  delete config.kind;
  const key = nonBlankString(record.id) ?? nonBlankString(record.name) ?? `check:${type}:${declarations.length}`;
  addDeclaration(declarations, type, key, config);
}

function addCommandList(
  declarations: VerificationDeclaration[],
  value: unknown,
  defaultType?: string,
  defaultTimeoutSeconds?: number | null,
): void {
  if (!Array.isArray(value)) {
    if (typeof value === "string") {
      addCommandList(declarations, [value], defaultType, defaultTimeoutSeconds);
      return;
    }
    if (value && typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (Array.isArray(record.commands)) addCommandList(declarations, record.commands, defaultType, defaultTimeoutSeconds);
      for (const type of ["command", "test", "lint", "typecheck"]) {
        if (record[type] !== undefined) addCommandList(declarations, record[type], type, defaultTimeoutSeconds);
      }
    }
    return;
  }
  for (const item of value) {
    if (typeof item === "string" || Array.isArray(item)) {
      const type = defaultType ?? inferredCommandType(item);
      const config: Record<string, unknown> = {
        command: item,
      };
      if (defaultTimeoutSeconds !== null && defaultTimeoutSeconds !== undefined) {
        config.timeout_seconds = defaultTimeoutSeconds;
      }
      addDeclaration(declarations, type, `command:${declarations.length}`, config);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const command = record.command ?? record.argv ?? record.value;
    if (command === undefined) continue;
    const type = nonBlankString(record.verifier_type)
      ?? nonBlankString(record.type)
      ?? defaultType
      ?? inferredCommandType(command);
    const config: Record<string, unknown> = { ...record, command };
    if (config.timeout_seconds === undefined && defaultTimeoutSeconds !== null && defaultTimeoutSeconds !== undefined) {
      config.timeout_seconds = defaultTimeoutSeconds;
    }
    delete config.verifier_type;
    delete config.type;
    addDeclaration(declarations, type, `command:${declarations.length}`, config);
  }
}

function addDeclaration(
  declarations: VerificationDeclaration[],
  type: string,
  key: string,
  config: Record<string, unknown>,
): void {
  declarations.push({ verifier_type: type as VerifierType, key, config });
}

function runRequiredOutputs(contract: Record<string, unknown>): unknown[] {
  const outputs = arrayValue(contract.required_outputs_json);
  const fromTask = objectValue(contract.source).kind === "task";
  return outputs.flatMap<unknown>((item) => {
    if (fromTask && !isRunOutputCheck(item)) return [];
    if (typeof item !== "string") return [item];
    if (item.startsWith("file:")) return [{ type: "file_exists", path: item.slice(5) }];
    if (item.startsWith("proposal:")) return [{ type: "proposal_created", proposal_type: item.slice(9) }];
    return [{ type: "artifact_exists", title: item }];
  });
}

function hasExecutableCommandDeclarations(declarations: VerificationDeclaration[]): boolean {
  return declarations.some((declaration) =>
    ["command", "test", "lint", "typecheck"].includes(declaration.verifier_type)
    && declaration.config.command !== undefined,
  );
}

function inferredCommandType(command: unknown): string {
  const text = Array.isArray(command) ? command.join(" ").toLowerCase() : String(command).toLowerCase();
  if (/type[-_ ]?check|tsc/.test(text)) return "typecheck";
  if (/lint|eslint|stylelint/.test(text)) return "lint";
  if (/test|vitest|jest|pytest/.test(text)) return "test";
  return "command";
}

function hasCollectedPatchInOutput(value: unknown): boolean {
  const output = objectValue(value);
  return arrayValue(output.materialization).some((item) => {
    const record = objectValue(item);
    return record.kind === "code_patch" && ["succeeded", "warning"].includes(String(record.status));
  });
}

function dedupeDeclarations(declarations: VerificationDeclaration[]): VerificationDeclaration[] {
  const seen = new Set<string>();
  return declarations.filter((declaration) => {
    const key = `${declaration.verifier_type}:${JSON.stringify(declaration.config)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function evaluateDeclaration(
  input: VerificationInput,
  declaration: VerificationDeclaration,
  changed: ChangedFiles,
  commandExecutor?: VerificationCommandExecutor,
): Promise<RawVerificationResult> {
  const startedAt = new Date().toISOString();
  const type = declaration.verifier_type;
  let result: Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key">;
  try {
    result = await evaluateByType(input, declaration, changed, commandExecutor);
  } catch (error) {
    result = {
      status: "error",
      summary: error instanceof Error ? error.message : "Verifier failed unexpectedly.",
      evidence_refs_json: { source: "verification_engine", verifier_key: declaration.key },
      details_json: {},
    };
  }
  return {
    verifier_type: type,
    key: declaration.key,
    ...result,
    started_at: startedAt,
    completed_at: new Date().toISOString(),
  };
}

async function evaluateByType(
  input: VerificationInput,
  declaration: VerificationDeclaration,
  changed: ChangedFiles,
  commandExecutor?: VerificationCommandExecutor,
): Promise<Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key">> {
  const type = declaration.verifier_type;
  if (["command", "test", "lint", "typecheck"].includes(type)) {
    return evaluateCommand(input.run.id, input.execution_target, declaration, commandExecutor);
  }
  if (type === "file_exists") return evaluateFileExistsAsync(input.run.id, input.execution_target, declaration.config, commandExecutor);
  if (type === "file_changed") return evaluateFileChanged(changed, declaration.config);
  if (type === "diff_scope") return evaluateDiffScope(changed, declaration.config);
  if (type === "no_forbidden_change") return evaluateNoForbiddenChange(changed, declaration.config);
  if (type === "artifact_exists") return evaluateArtifactExists(input.materialization_items, declaration.config);
  if (type === "artifact_schema") return evaluateArtifactSchema(input.output_json, declaration.config);
  if (type === "output_schema") return evaluateOutputSchema(input.output_json, declaration.config);
  if (type === "proposal_created") return evaluateProposalCreated(input.materialization_items, declaration.config);
  if (type === "manual_review" || type === "model_judge") {
    return {
      status: "skipped",
      summary: `${type} is declared but not implemented in verification_engine.v1.`,
      evidence_refs_json: { source: "verification_engine", verifier_type: type },
      details_json: { implementation_status: "deferred" },
    };
  }
  if (type === "recipe_ref") {
    return {
      status: "error",
      summary: `Verification recipe '${nonBlankString(declaration.config.recipe_ref) ?? "unknown"}' could not be resolved in this space.`,
      evidence_refs_json: { source: "validation_recipe", recipe_ref: declaration.config.recipe_ref },
      details_json: { implementation_status: "recipe_not_found" },
    };
  }
  return {
    status: "error",
    summary: `Unsupported verifier type '${type}'.`,
    evidence_refs_json: { source: "verification_engine", verifier_type: type },
    details_json: {},
  };
}

async function evaluateCommand(
  runId: string,
  target: VerificationTarget | null,
  declaration: VerificationDeclaration,
  executor?: VerificationCommandExecutor,
): Promise<Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key">> {
  if (!target) return unavailable("An execution host workspace is required for command verification.");
  if (!executor) return unavailable("Host command verification is unavailable.");
  const command = verificationCommandArgv(declaration.config.command);
  if(!command)return unavailable('Invalid validation command: use one executable with quoted arguments, without shell operators, environment expansion or empty arguments.');
  const requestedTimeout = finiteNumber(declaration.config.timeout_seconds);
  const timeout = Math.min(
    MAX_COMMAND_TIMEOUT_SECONDS,
    Math.max(1, requestedTimeout ?? MAX_COMMAND_TIMEOUT_SECONDS),
  );
  const started = Date.now();
  const execution = await executor.run({ runId, target, command, timeoutSeconds: timeout });
  if (execution.returncode === 0 && !execution.timed_out) {
    return {
      status: "passed",
      summary: `${declaration.verifier_type} command passed.`,
      evidence_refs_json: {
        source: "validation_recipe",
        command: command[0],
        verifier_type: declaration.verifier_type,
      },
      details_json: { exit_code: 0, duration_ms: Date.now() - started },
    };
  }
  const runnerUnavailable = execution.failure_code === "sandbox_runner_unavailable"
    || execution.failure_code === "sandbox_namespace_unavailable";
  // What the host actually said, kept rather than replaced. Both of these are
  // read by a person deciding what to do next, and a summary that names only
  // the verifier leaves them with a Run that "failed its acceptance checks"
  // and no way to learn that the workspace could not be resolved or that a
  // test asserted something false. Bounded, because a recipe can print a lot.
  const outputLines=[execution.stdout,execution.stderr].flatMap(text=>text.split("\n").map(line=>line.trim()).filter(Boolean));
  const explanation=outputLines.find(line=>/\bERR_[A-Z_]+\b|^(?:Error:|error:|FAIL\b)|\berror TS\d+:/.test(line))
    ??execution.stdout.trim().split("\n").filter(Boolean).at(-1)
    ??execution.stderr.trim().split("\n").filter(Boolean).at(-1);
  const said=redactEvidenceText(explanation)?.slice(0,300);
  const diagnostics=`stdout:\n${redactEvidenceText(execution.stdout)?.slice(0,2800)??''}\nstderr:\n${redactEvidenceText(execution.stderr)?.slice(0,2800)??''}`;
  return {
    status: runnerUnavailable ? "error" : "failed",
    summary: [
      runnerUnavailable
        ? `${declaration.verifier_type} command could not be run on the execution host.`
        : `${declaration.verifier_type} command failed (exit ${execution.returncode}).`,
      said,
    ].filter(Boolean).join(" "),
    evidence_refs_json: { source: "validation_recipe", command: command[0], verifier_type: declaration.verifier_type },
    details_json: {
      exit_code: execution.returncode,
      timed_out: execution.timed_out,
      failure_code: execution.failure_code ?? null,
      ...(execution.unanswered ? { unanswered: execution.unanswered } : {}),
      duration_ms: Date.now() - started,
      ...(said ? { host_message: said } : {}),
      ...(diagnostics?{command_diagnostics:diagnostics}:{}),
    },
  };
}

/**
 * Asked on the host, like every other verifier, rather than `stat`-ed here.
 * `test -e` through the same command channel needs no second path rules, and
 * it is the same answer on the built-in host and a paired machine.
 */
async function evaluateFileExistsAsync(
  runId: string,
  target: VerificationTarget | null,
  config: Record<string, unknown>,
  executor?: VerificationCommandExecutor,
): Promise<Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key">> {
  const path = nonBlankString(config.path) ?? nonBlankString(config.value);
  if (!target) return unavailable("An execution host workspace is required for file_exists verification.");
  if (!executor) return unavailable("Host command verification is unavailable.");
  if (!path || !safeRelativePath(path)) return unavailable("file_exists requires a safe relative path.");
  const execution = await executor.run({ runId, target, command: ["test", "-e", path], timeoutSeconds: 30 });
  if (execution.failure_code || execution.timed_out) {
    const result = unavailable(`file_exists verification could not reach the execution host: ${execution.stderr || execution.failure_code || "timed out"}`);
    // It changes nothing, so it can simply be asked again.
    return execution.unanswered ? { ...result, details_json: { ...result.details_json, unanswered: "waiting" } } : result;
  }
  const exists = execution.returncode === 0;
  return {
    status: exists ? "passed" : "failed",
    summary: exists ? `Required path '${path}' exists.` : `Required path '${path}' does not exist.`,
    evidence_refs_json: { source: "execution_host", path },
    details_json: {},
  };
}

function evaluateFileChanged(
  changed: ChangedFiles,
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  if (changed.error) return unavailable(changed.error);
  const requested = nonBlankString(config.path);
  const matched = changed.paths.filter((path) => !requested || requested === "*" || matchesPath(path, requested));
  return {
    status: matched.length > 0 ? "passed" : "failed",
    summary: matched.length > 0 ? "Expected file change was detected." : "Expected file change was not detected.",
    evidence_refs_json: { source: "git", changed_paths: changed.paths, requested_path: requested },
    details_json: { matched_paths: matched },
  };
}

function evaluateDiffScope(
  changed: ChangedFiles,
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  if (changed.error) return unavailable(changed.error);
  const allowed = stringArray(config.allowed_paths ?? config.paths);
  if (allowed.length === 0) return unavailable("diff_scope requires allowed_paths.");
  // Exact: an allowed `package.json` means the root one, not every file of
  // that name. The same-name fallback stays in the forbidden direction, where
  // matching more is the conservative error.
  const outside = changed.paths.filter((path) => !allowed.some((pattern) => matchesPath(path, pattern, { sameName: false })));
  return {
    status: outside.length === 0 ? "passed" : "failed",
    summary: outside.length === 0 ? "All changes are within the declared diff scope." : "Changes escaped the declared diff scope.",
    evidence_refs_json: { source: "git", allowed_paths: allowed, changed_paths: changed.paths },
    details_json: { outside_scope: outside },
  };
}

function evaluateNoForbiddenChange(
  changed: ChangedFiles,
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  if (changed.error) return unavailable(changed.error);
  const forbidden = stringArray(config.forbidden_paths);
  const violations = changed.paths.filter((path) => forbidden.some((pattern) => matchesPath(path, pattern)));
  return {
    status: violations.length === 0 ? "passed" : "failed",
    summary: violations.length === 0 ? "No forbidden paths were changed." : "A forbidden path was changed.",
    evidence_refs_json: { source: "git", forbidden_paths: forbidden, changed_paths: changed.paths },
    details_json: { violations },
  };
}

function evaluateArtifactExists(
  items: RunMaterializationItemSummary[],
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  const expectedTitle = nonBlankString(config.title) ?? nonBlankString(config.name);
  const expectedType = nonBlankString(config.artifact_type) ?? nonBlankString(config.artifactType);
  const candidates = items.filter((item) => item.kind === "artifact" && item.status === "succeeded");
  const matched = candidates.filter((item) => {
    const metadata = objectValue(item.metadata_json);
    return (!expectedTitle || nonBlankString(metadata.title) === expectedTitle)
      && (!expectedType || nonBlankString(metadata.artifact_type) === expectedType);
  });
  return {
    status: matched.length > 0 ? "passed" : "failed",
    summary: matched.length > 0 ? "Required artifact was materialized." : "Required artifact was not materialized.",
    evidence_refs_json: { source: "run_materialization", artifact_ids: matched.map((item) => item.artifact_id).filter(Boolean) },
    details_json: { expected_title: expectedTitle, expected_type: expectedType, candidate_count: candidates.length },
  };
}

function evaluateProposalCreated(
  items: RunMaterializationItemSummary[],
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  const expectedType = nonBlankString(config.proposal_type) ?? nonBlankString(config.type);
  const candidates = items.filter(
    (item) => ["proposal", "code_patch"].includes(item.kind) && item.status === "succeeded" && Boolean(item.proposal_id),
  );
  const matched = candidates.filter((item) => {
    const metadata = objectValue(item.metadata_json);
    return !expectedType || item.kind === "code_patch" || nonBlankString(metadata.proposal_type) === expectedType;
  });
  return {
    status: matched.length > 0 ? "passed" : "failed",
    summary: matched.length > 0 ? "Required proposal was created." : "Required proposal was not created.",
    evidence_refs_json: { source: "run_materialization", proposal_ids: matched.map((item) => item.proposal_id).filter(Boolean) },
    details_json: { expected_type: expectedType, candidate_count: candidates.length },
  };
}

function evaluateArtifactSchema(
  outputJson: unknown,
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  const artifacts = arrayValue(objectValue(outputJson).artifacts);
  const index = finiteNumber(config.index);
  const candidate = index === null ? artifacts[0] : artifacts[index];
  if (!candidate) return failed("Expected output artifact was not present.");
  const content = nonBlankString(objectValue(candidate).content);
  if (content === null) return unavailable("Artifact schema verification requires inline artifact content.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return failed("Artifact content is not valid JSON.");
  }
  return schemaResult(parsed, config.schema, "Artifact schema passed.", "Artifact schema failed.");
}

function evaluateOutputSchema(
  outputJson: unknown,
  config: Record<string, unknown>,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  return schemaResult(outputJson, config.schema, "Output schema passed.", "Output schema failed.");
}

function schemaResult(
  value: unknown,
  schema: unknown,
  passedSummary: string,
  failedSummary: string,
): Omit<RawVerificationResult, "started_at" | "completed_at" | "verifier_type" | "key"> {
  if (!schema || typeof schema !== "object") return unavailable("Schema verifier requires a JSON schema object.");
  const errors: string[] = [];
  validateSchema(value, schema as Record<string, unknown>, "$", errors);
  return {
    status: errors.length === 0 ? "passed" : "failed",
    summary: errors.length === 0 ? passedSummary : failedSummary,
    evidence_refs_json: { source: "json_schema" },
    details_json: { error_count: errors.length, error_codes: errors.slice(0, 20) },
  };
}

function validateSchema(value: unknown, schema: Record<string, unknown>, path: string, errors: string[]): void {
  const type = nonBlankString(schema.type);
  if (type && !matchesJsonType(value, type)) errors.push(`${path}:type:${type}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((candidate) => JSON.stringify(candidate) === JSON.stringify(value))) {
    errors.push(`${path}:enum`);
  }
  if (Object.hasOwn(schema, "const") && JSON.stringify(schema.const) !== JSON.stringify(value)) errors.push(`${path}:const`);
  if (typeof schema.minLength === "number" && typeof value === "string" && value.length < schema.minLength) errors.push(`${path}:minLength`);
  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    value.forEach((item, index) => validateSchema(item, schema.items as Record<string, unknown>, `${path}[${index}]`, errors));
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    for (const required of stringArray(schema.required)) {
      if (!Object.hasOwn(object, required)) errors.push(`${path}.${required}:required`);
    }
    const properties = objectValue(schema.properties);
    for (const [key, childSchema] of Object.entries(properties)) {
      if (Object.hasOwn(object, key) && childSchema && typeof childSchema === "object") {
        validateSchema(object[key], childSchema as Record<string, unknown>, `${path}.${key}`, errors);
      }
    }
  }
}

function matchesJsonType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

async function changedFiles(
  runId: string,
  target: VerificationTarget | null,
  baseCommitSha: string | null,
  executor?: VerificationCommandExecutor,
): Promise<ChangedFiles> {
  if (!target) return { paths: [], error: "An execution host workspace is required for git verification." };
  if (!executor) return { paths: [], error: "Git verification could not be run on the execution host." };
  const base = baseCommitSha && /^[0-9a-f]{7,64}$/i.test(baseCommitSha) ? baseCommitSha : "HEAD";
  try {
    // NUL-separated, so no path is quoted or split; every untracked file is
    // listed rather than its new directory; and a rename names both ends, so
    // moving a forbidden file away still changes it.
    const diff = await executor.run({
      runId, target, command: ["git", "diff", "--name-only", "--no-renames", "-z", base], timeoutSeconds: 30,
    });
    const status = await executor.run({
      runId, target, command: ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], timeoutSeconds: 30,
    });
    if (diff.unanswered || status.unanswered) return { paths: [], error: "The execution host did not answer the Git inspection.", unanswered: true };
    if (diff.returncode !== 0 || status.returncode !== 0 || diff.failure_code || status.failure_code || diff.timed_out || status.timed_out) throw new Error("git failed or returned incomplete evidence");
    const paths = new Set<string>();
    for (const value of diff.stdout.split("\0")) if (value) paths.add(normalizeGitPath(value));
    const entries = status.stdout.split("\0");
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!;
      if (entry.length < 4) continue;
      paths.add(normalizeGitPath(entry.slice(3)));
      // `XY to\0from`: a rename's source is a change, a copy's is not.
      if (/[RC]/.test(entry.slice(0, 2))) {
        const source = entries[(index += 1)];
        if (source && entry.slice(0, 2).includes("R")) paths.add(normalizeGitPath(source));
      }
    }
    return { paths: [...paths].sort(), error: null };
  } catch {
    return { paths: [], error: "Git change inspection failed." };
  }
}

function aggregateResults(results: RawVerificationResult[]) {
  const groups = new Map<string, RawVerificationResult[]>();
  for (const result of results) {
    const group = groups.get(result.verifier_type);
    if (group) group.push(result);
    else groups.set(result.verifier_type, [result]);
  }
  return [...groups.entries()].map(([verifierType, group]) => {
    const counts: Record<VerificationStatus, number> = { error: 0, failed: 0, skipped: 0, passed: 0 };
    let firstError: RawVerificationResult | undefined;
    let firstProblem: RawVerificationResult | undefined;
    for (const result of group) {
      counts[result.status] += 1;
      if (result.status === "error") firstError ??= result;
      if (result.status !== "passed") firstProblem ??= result;
    }
    const status: VerificationStatus = counts.error ? "error"
      : counts.failed ? "failed"
      : counts.skipped ? "skipped"
      : "passed";
    return {
      verifier_type: verifierType,
      verifier_version: VERIFICATION_ENGINE_VERSION,
      status,
      summary: group.length === 1
        ? group[0]!.summary
        : firstError
          ? `${counts.error}/${group.length} ${verifierType} checks could not run. ${firstError.summary}`
          : `${counts.passed}/${group.length} ${verifierType} checks passed.${firstProblem ? ` ${firstProblem.summary}` : ""}`,
      evidence_refs_json: {
        checks: group.map((result) => ({
          key: result.key,
          status: result.status,
          evidence: result.evidence_refs_json,
        })),
      },
      details_json: {
        checks: group.map((result) => ({ key: result.key, status: result.status, details: result.details_json })),
      },
      started_at: group[0]!.started_at,
      completed_at: group[group.length - 1]!.completed_at,
    };
  });
}

function unavailable(summary: string) {
  return {
    status: "error" as const,
    summary,
    evidence_refs_json: { source: "verification_engine" },
    details_json: { availability: "missing_prerequisite" },
  };
}

function failed(summary: string) {
  return {
    status: "failed" as const,
    summary,
    evidence_refs_json: { source: "verification_engine" },
    details_json: {},
  };
}

function safeRelativePath(value: string): boolean {
  return value.length > 0 && !value.includes("\0") && !isAbsolute(value) && !value.split(/[\\/]+/).includes("..");
}

/** `sameName`: whether a bare file name also matches that name in any directory. */
function matchesPath(path: string, pattern: string, options: { sameName: boolean } = { sameName: true }): boolean {
  const normalizedPath = normalizeGitPath(path);
  const normalizedPattern = normalizeGitPath(pattern);
  if (normalizedPattern === "*") return true;
  const regex = new RegExp(`^${escapeRegex(normalizedPattern)
    .replaceAll("\\*\\*/", "(?:.*/)?")
    .replaceAll("\\*\\*", ".*")
    .replaceAll("\\*", "[^/]*")
    .replaceAll("\\?", "[^/]")}$`);
  return regex.test(normalizedPath)
    || normalizedPath === normalizedPattern
    || (options.sameName && basename(normalizedPath) === normalizedPattern);
}

/** Escapes every regex metacharacter, `*` and `?` included, so the glob replacements above find them. */
function escapeRegex(value: string): string {
  return value.replace(/[.*?+^${}()|[\]\\]/g, "\\$&");
}

function normalizeGitPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
