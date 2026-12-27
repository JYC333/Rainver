import { describe, expect, it } from "vitest";
import { verifyTaskWorkspace, workspaceVerificationPlan, type VerificationCommandExecutor } from "../src/modules/runs/verification/engine.js";
import type { VerificationPlanReader } from "../src/modules/runs/verification/repository.js";
import type { RunRecord } from "../src/modules/runs/repository.js";

/**
 * A merge's gate (ADR 0016 §11): the Task's declared checks, asked again of
 * its rebased worktree. Only what a workspace can answer is asked — a Run's
 * outputs are not part of the tree being merged. A check that could not
 * run does not say yes. Do not treat an unrun check as a pass.
 */
const emptyPlan: VerificationPlanReader = {
  async getPlan() {
    return {
      recipe_id: null, commands: null, required_checks: null, artifact_expectations: null,
      timeout_seconds: null, profile_test_commands: null, profile_build_commands: null, forbidden_paths: null,
    };
  },
};
const target = { host_id: "host-1", workspace_location_id: "loc-1", workspace: { kind: "location" as const, workspace_location_id: "loc-1", worktree: { task_id: "task-1" } } };

function runWith(acceptance: unknown): RunRecord {
  return {
    id: "run-1", space_id: "space-1", project_folder_id: null,
    contract_snapshot_json: { source: { kind: "task", id: "task-1" }, acceptance_criteria_json: acceptance },
  } as unknown as RunRecord;
}

function executor(returncode: number, seen: string[][] = []): VerificationCommandExecutor {
  return {
    async run(input) {
      seen.push(input.command);
      return { returncode, stdout: "", stderr: "", timed_out: false };
    },
  };
}

describe("a merge's verification", () => {
  it("asks the workspace checks in the Task worktree and skips a Run's output checks", async () => {
    const seen: string[][] = [];
    const outcome = await verifyTaskWorkspace(emptyPlan, executor(0, seen), {
      run: runWith([{ type: "test", command: ["npm", "test"] }, { type: "artifact_exists", artifact_type: "report" }]),
      target,
      base_commit_sha: "a".repeat(40),
    });
    expect(outcome.status).toBe("passed");
    expect(outcome.checks.map((check) => check.verifier_type)).toEqual(["test"]);
    expect(seen).toEqual([["npm", "test"]]);
  });

  it("fails the gate on a failing check", async () => {
    const outcome = await verifyTaskWorkspace(emptyPlan, executor(1), {
      run: runWith([{ type: "test", command: ["npm", "test"] }]),
      target,
      base_commit_sha: "a".repeat(40),
    });
    expect(outcome.status).toBe("failed");
  });

  it("reads path globs in diff scope and forbidden-path checks", async () => {
    const changedFiles = (paths: string[]): VerificationCommandExecutor => ({
      async run(input) {
        // `git diff --name-only -z`: NUL-terminated names.
        const stdout = input.command[1] === "diff" ? paths.map((path) => `${path}\0`).join("") : "";
        return { returncode: 0, stdout, stderr: "", timed_out: false };
      },
    });
    const verify = (paths: string[], acceptance: unknown) => verifyTaskWorkspace(emptyPlan, changedFiles(paths), {
      run: runWith(acceptance), target, base_commit_sha: "a".repeat(40),
    });

    await expect(verify(["src/a/b.ts"], [{ type: "diff_scope", allowed_paths: ["src/**"] }]))
      .resolves.toMatchObject({ status: "passed" });
    await expect(verify(["docs/a.md"], [{ type: "diff_scope", allowed_paths: ["src/**"] }]))
      .resolves.toMatchObject({ status: "failed" });
    await expect(verify(["config/prod.yaml"], [{ type: "no_forbidden_change", forbidden_paths: ["config/*.yaml"] }]))
      .resolves.toMatchObject({ status: "failed" });
    await expect(verify(["secrets/key.txt"], [{ type: "no_forbidden_change", forbidden_paths: ["**/secrets/**"] }]))
      .resolves.toMatchObject({ status: "failed" });
    await expect(verify(["src/a.ts"], [{ type: "no_forbidden_change", forbidden_paths: ["**/secrets/**", "a?.md"] }]))
      .resolves.toMatchObject({ status: "passed" });
  });

  it("is not required when the Task declares nothing a workspace can answer", async () => {
    const outcome = await verifyTaskWorkspace(emptyPlan, executor(0), {
      run: runWith([{ type: "artifact_exists", artifact_type: "report" }]),
      target,
      base_commit_sha: "a".repeat(40),
    });
    expect(outcome).toEqual({ status: "not_required", checks: [] });
  });
});

/** Reuse of command results the caller has bound to one exact tree and environment. */
describe("workspace verification reuse", () => {
  const recipe = { getPlan: async () => ({ recipe_id: null, commands: [["one"], ["two"], ["three"]], required_checks: [{ type: "file_exists", path: "out.txt" }], artifact_expectations: null, timeout_seconds: null, profile_test_commands: null, profile_build_commands: null, forbidden_paths: null }) } as never;
  const run = { id: "run", contract_snapshot_json: {}, output_json: null } as never;
  async function verify(reuse: { passed: string[]; same_worktree: boolean } | null, fails: (argv: string[], attempt: number) => boolean = () => false) {
    const ran: string[] = [];
    let recorded: string[] = [];
    const outcome = await verifyTaskWorkspace(recipe, {
      run: async ({ command }) => { ran.push(command[0]!); return { returncode: fails(command, ran.length) ? 1 : 0, stdout: "", stderr: "", timed_out: false }; },
    }, { run, target: { host_id: "host" }, base_commit_sha: "a".repeat(40), reuse: { ...(reuse ?? { passed: [], same_worktree: false }), record: async (passed) => { recorded = passed; } } });
    return { outcome, ran, recorded };
  }

  it("runs only what is missing in the same worktree, and always the file checks", async () => {
    const all = (await verify(null)).recorded;
    expect(all).toHaveLength(3);
    const resumed = await verify({ passed: all.slice(0, 1), same_worktree: true });
    expect(resumed.ran).toEqual(["two", "three", "test"]);
    expect(resumed.outcome.status).toBe("passed");
    expect((await verify({ passed: all, same_worktree: false })).ran).toEqual(["test"]);
  });

  it("does not skip part of a list, or a changed list, in a fresh worktree", async () => {
    const all = (await verify(null)).recorded;
    expect((await verify({ passed: all.slice(0, 2), same_worktree: false })).ran).toEqual(["one", "two", "three", "test"]);
    expect((await verify({ passed: [...all, "removed"], same_worktree: false })).ran).toEqual(["one", "two", "three", "test"]);
    expect((await verify({ passed: [all[1]!, all[0]!, all[2]!], same_worktree: true })).ran).toEqual(["one", "two", "three", "test"]);
  });

  it("records nothing past a failure, and runs everything again before a reused result can fail", async () => {
    const all = (await verify(null)).recorded;
    expect((await verify(null, (argv) => argv[0] === "two")).recorded).toEqual(all.slice(0, 1));
    // The skipped commands had built what the file check reads.
    const again = await verify({ passed: all, same_worktree: false }, (argv, attempt) => argv[0] === "test" && attempt === 1);
    expect(again.ran).toEqual(["test", "one", "two", "three", "test"]);
    expect(again.outcome.status).toBe("passed");
  });

  it("repeats nothing when a later command fails in the worktree that already holds the earlier output", async () => {
    const all = (await verify(null)).recorded;
    const failed = await verify({ passed: all.slice(0, 2), same_worktree: true }, (argv) => argv[0] === "three");
    expect(failed.outcome.status).toBe("failed");
    expect(failed.ran).toEqual(["three", "test"]);
  });
});

describe("unattended workspace verification", () => {
  const planOf = (commands: unknown) => ({ getPlan: async () => ({ ...(await emptyPlan.getPlan({} as never)), commands }) }) as VerificationPlanReader;
  const input = (acceptance: unknown) => ({ run: runWith(acceptance), target, base_commit_sha: "a".repeat(40), unattended: true });

  it("needs a declared command, not only file checks", async () => {
    const seen: string[][] = [];
    const file = [{ type: "file_exists", path: "a.txt" }];
    expect((await verifyTaskWorkspace(emptyPlan, executor(0, seen), input(file))).status).toBe("not_required");
    expect(seen).toEqual([]);
    expect((await verifyTaskWorkspace(planOf([["one"]]), executor(0), input(file))).status).toBe("passed");
  });

  it("stops at the first failure and reports the rest as skipped", async () => {
    const seen: string[][] = [];
    const outcome = await verifyTaskWorkspace(planOf([["one"], ["two"]]), executor(1, seen), input([]));
    expect(seen).toEqual([["one"]]);
    expect(outcome.status).toBe("failed");
    expect(outcome.checks.map((check) => check.status)).toEqual(["failed", "skipped"]);
  });

  it("sends nothing to the Host when the declarations it reads are not the approved ones", async () => {
    const seen: string[][] = [];
    const approved_plan = await workspaceVerificationPlan(planOf([["one"]]), runWith([]));
    const forbidden = [{ type: "file_changed", path: "a" }];
    for (const outcome of [
      await verifyTaskWorkspace(planOf([["two"]]), executor(0, seen), { ...input([]), approved_plan }),
      await verifyTaskWorkspace(planOf([["one"]]), executor(0, seen), { ...input(forbidden), approved_plan }),
      await verifyTaskWorkspace(emptyPlan, executor(0, seen), { ...input([]), approved_plan }),
    ]) expect(outcome).toEqual({ status: "plan_changed", checks: [] });
    expect(seen).toEqual([]);
    expect((await verifyTaskWorkspace(planOf([["one"]]), executor(0, seen), { ...input([]), approved_plan })).status).toBe("passed");
  });

  it("names the declarations it answered, so any change to them is visible", async () => {
    const { plan } = await verifyTaskWorkspace(planOf([["one"]]), executor(0), input([]));
    expect(await workspaceVerificationPlan(planOf([["one"]]), runWith([]))).toBe(plan);
    expect(await workspaceVerificationPlan(planOf([["one"], ["two"]]), runWith([]))).not.toBe(plan);
    expect(await workspaceVerificationPlan(planOf([["one"]]), runWith([{ type: "file_exists", path: "a" }]))).not.toBe(plan);
  });
});
