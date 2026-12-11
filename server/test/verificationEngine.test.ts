import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunMaterializationItemSummary } from "@rainver/protocol";
import type { AgentRunRecord, Queryable } from "../src/modules/runs/repository.js";
import {
  PgVerificationEngine,
  buildVerificationDeclarations,
  hasDeclaredVerificationChecks,
  summarizeVerificationResults,
} from "../src/modules/runs/verification/index.js";

function run(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: "run-1",
    space_id: "space-1",
    agent_id: "agent-1",
    agent_version_id: "version-1",
    execution_kind: "agent",
    status: "succeeded",
    mode: "live",
    prompt: null,
    instruction: null,
    project_folder_id: null,
    session_id: null,
    project_id: null,
    runtime_key: "opencode",
    model_provider_id: null,
    required_sandbox_level: "none",
    trigger_origin: "manual",
    started_at: null,
    ended_at: new Date().toISOString(),
    contract_snapshot_json: {},
    output_json: {},
    ...overrides,
  };
}

function emptyPlan() {
  return {
    recipe_id: null,
    commands: null,
    required_checks: null,
    artifact_expectations: null,
    timeout_seconds: null,
    profile_test_commands: null,
    profile_build_commands: null,
    forbidden_paths: null,
  };
}

class VerificationDb implements Queryable {
  readonly inserts: unknown[][] = [];

  async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
    if (sql.includes("FROM project_folders")) return { rows: [], rowCount: 0 } as { rows: Row[]; rowCount: number };
    if (sql.includes("INSERT INTO verification_results")) {
      this.inserts.push([...params]);
      return {
        rows: [{
          id: "verification-1",
          space_id: params[1],
          run_id: params[2],
          verifier_type: params[3],
          verifier_version: params[4],
          status: params[5],
          summary: params[6],
          evidence_refs_json: params[7],
          details_json: params[8],
          started_at: params[9],
          completed_at: params[10],
          created_at: params[11],
        }] as Row[],
        rowCount: 1,
      };
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  }
}

describe("verification engine", () => {
  it("distinguishes a group of commands that could not start from failed tests", async () => {
    const engine = new PgVerificationEngine(new VerificationDb(), undefined, {
      async run() { return { returncode: 1, stdout: '', stderr: 'Managed runtime binding requires both runtime key and installation.', timed_out: false, failure_code: 'sandbox_runner_unavailable' as const }; },
    });
    const results = await engine.verify({
      run: run({ contract_snapshot_json: { acceptance_criteria_json: { checks: [
        { type: 'test', command: ['pnpm', 'test:unit'] }, { type: 'test', command: ['pnpm', 'test:integration'] },
      ] } } }),
      execution_target: { host_id: 'host-1' }, base_commit_sha: null, output_json: {}, materialization_items: [],
    });
    expect(results[0]).toMatchObject({ verifier_type: 'test', status: 'error' });
    expect(results[0]!.summary).toContain('2/2 test checks could not run');
    expect(results[0]!.summary).toContain('requires both runtime key and installation');
  });

  it.each([
    {
      commands: ["failed-first", "passed", "failed-second"],
      status: "failed",
      summary: "1/3 test checks passed. test command failed (exit 1). failed-first",
    },
    {
      commands: ["failed-first", "error-first", "passed", "error-second"],
      status: "error",
      summary: "2/4 test checks could not run. test command could not be run on the execution host. error-first",
    },
  ])("summarizes mixed test checks as $status", async ({ commands, status, summary }) => {
    const engine = new PgVerificationEngine(new VerificationDb(), undefined, {
      async run({ command }) {
        const check = command[1]!;
        return {
          returncode: check === "passed" ? 0 : 1,
          stdout: "",
          stderr: check,
          timed_out: false,
          ...(check.startsWith("error-") ? { failure_code: "sandbox_runner_unavailable" as const } : {}),
        };
      },
    });
    const results = await engine.verify({
      run: run({ contract_snapshot_json: { acceptance_criteria_json: {
        checks: commands.map((check) => ({ type: "test", command: ["pnpm", check] })),
      } } }),
      execution_target: { host_id: "host-1" },
      base_commit_sha: null,
      output_json: {},
      materialization_items: [],
    });
    expect(results).toMatchObject([{ verifier_type: "test", status, summary }]);
  });

  it("normalizes contract checks and required outputs into deterministic declarations", () => {
    const current = run({
      contract_snapshot_json: {
        acceptance_criteria_json: {
          checks: [{ type: "output_schema", schema: { type: "object" } }],
        },
        required_outputs_json: ["file:report.json", { type: "proposal_created", proposal_type: "follow_up_task" }],
      },
    });
    const declarations = buildVerificationDeclarations(current, {
      recipe_id: null,
      commands: null,
      required_checks: null,
      artifact_expectations: null,
      timeout_seconds: null,
      profile_test_commands: null,
      profile_build_commands: null,
      forbidden_paths: null,
    }, []);

    expect(declarations.map((item) => item.verifier_type)).toEqual([
      "output_schema",
      "file_exists",
      "proposal_created",
    ]);
    expect(hasDeclaredVerificationChecks(current)).toBe(true);
  });

  it("leaves Task artifact type labels to Task settlement", () => {
    const current = run({
      contract_snapshot_json: {
        source: { kind: "task", id: "task-1" },
        required_outputs_json: ["report", { artifact_type: "summary" }],
      },
    });
    expect(buildVerificationDeclarations(current, {
      recipe_id: null,
      commands: null,
      required_checks: null,
      artifact_expectations: null,
      timeout_seconds: null,
      profile_test_commands: null,
      profile_build_commands: null,
      forbidden_paths: null,
    }, [])).toEqual([]);
    expect(hasDeclaredVerificationChecks(current)).toBe(false);
    expect(hasDeclaredVerificationChecks(run({
      contract_snapshot_json: { required_outputs_json: ["report"] },
    }))).toBe(true);
  });

  it("preserves explicit Run checks in legacy Task contracts", () => {
    const current = run({
      contract_snapshot_json: {
        source: { kind: "task", id: "task-1" },
        required_outputs_json: [
          "file:report.md", "proposal:follow_up_task",
          { verifier_type: "artifact_exists", artifact_type: "report" },
          { type: "diff" },
        ],
      },
    });
    expect(buildVerificationDeclarations(current, {
      recipe_id: null,
      commands: null,
      required_checks: null,
      artifact_expectations: null,
      timeout_seconds: null,
      profile_test_commands: null,
      profile_build_commands: null,
      forbidden_paths: null,
    }, []).map((check) => check.verifier_type)).toEqual([
      "file_exists", "proposal_created", "artifact_exists",
    ]);
    expect(hasDeclaredVerificationChecks(current)).toBe(true);
  });

  it("declares a check only where it would build one", () => {
    // Natural-language criteria build no declaration, so a successful Run
    // must not be recorded as missing a verification nobody could run; a
    // check written with `kind` builds one and counts.
    const prose = run({
      contract_snapshot_json: {
        acceptance_criteria_json: { checks: ["all unit tests pass", "README updated"] },
      },
    });
    expect(buildVerificationDeclarations(prose, emptyPlan(), [])).toEqual([]);
    expect(hasDeclaredVerificationChecks(prose)).toBe(false);

    const byKind = run({
      contract_snapshot_json: {
        acceptance_criteria_json: { checks: [{ kind: "file_exists", path: "README.md" }] },
      },
    });
    expect(buildVerificationDeclarations(byKind, emptyPlan(), [])).toHaveLength(1);
    expect(hasDeclaredVerificationChecks(byKind)).toBe(true);
  });

  it("keeps diff_scope to the declared paths rather than any file with the same name", async () => {
    const engine = new PgVerificationEngine(new VerificationDb(), undefined, {
      async run(input) {
        const stdout = input.command[1] === "diff" ? "packages/protocol/package.json\0server/package.json\0" : "";
        return { returncode: 0, stdout, stderr: "", timed_out: false };
      },
    });
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: {
            checks: [
              { type: "diff_scope", allowed_paths: ["package.json"] },
              { type: "no_forbidden_change", forbidden_paths: ["package.json"] },
            ],
          },
        },
      }),
      execution_target: { host_id: "host-1", workspace_location_id: "loc-1" },
      base_commit_sha: "HEAD",
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });
    expect(results.find((result) => result.verifier_type === "diff_scope")).toMatchObject({ status: "failed" });
    // The forbidden direction stays conservative: a same-named file anywhere still counts.
    expect(results.find((result) => result.verifier_type === "no_forbidden_change")).toMatchObject({ status: "failed" });
  });

  it("treats plan verification recipe references as executable checks", () => {
    const current = run({
      contract_snapshot_json: {
        route_hints_json: { verification_recipe_refs: ["recipe-1"] },
      },
    });
    const declarations = buildVerificationDeclarations(current, {
      recipe_id: null,
      commands: null,
      required_checks: null,
      artifact_expectations: null,
      timeout_seconds: null,
      profile_test_commands: null,
      profile_build_commands: null,
      forbidden_paths: null,
      missing_recipe_refs: ["recipe-1"],
    }, []);

    expect(declarations).toEqual(expect.arrayContaining([
      expect.objectContaining({ verifier_type: "recipe_ref", key: "recipe_ref:recipe-1" }),
    ]));
    expect(hasDeclaredVerificationChecks(current)).toBe(true);
  });

  it("persists a passed output schema verification", async () => {
    const db = new VerificationDb();
    const engine = new PgVerificationEngine(db);
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: {
            checks: [{ type: "output_schema", schema: { type: "object", required: ["answer"] } }],
          },
        },
      }),
      execution_target: null,
      base_commit_sha: null,
      output_json: { answer: "verified" },
      materialization_items: [] as RunMaterializationItemSummary[],
    });

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ verifier_type: "output_schema", status: "passed" });
    expect(db.inserts).toHaveLength(1);
  });

  it("fails a declared schema instead of treating adapter success as completion", async () => {
    const db = new VerificationDb();
    const engine = new PgVerificationEngine(db);
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: {
            checks: [{ type: "output_schema", schema: { type: "object", required: ["answer"] } }],
          },
        },
      }),
      execution_target: null,
      base_commit_sha: null,
      output_json: { other: true },
      materialization_items: [] as RunMaterializationItemSummary[],
    });

    expect(results[0]?.status).toBe("failed");
    expect(summarizeVerificationResults(results).status).toBe("failed");
  });

  it("sends a validation command to the host that holds the workspace, not to a path here", async () => {
    const db = new VerificationDb();
    const calls: Array<{ command: string[]; target: unknown }> = [];
    const engine = new PgVerificationEngine(db, undefined, {
      async run(input) {
        calls.push({ command: input.command, target: input.target });
        return { returncode: 0, stdout: "", stderr: "", timed_out: false };
      },
    });
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: {
            checks: [{ type: "command", command: ["pnpm", "test"] }],
          },
        },
      }),
      execution_target: {
        host_id: "host-1",
        workspace_location_id: "loc-1",
        runtime_tree_key: "codex_cli",
        installation: "managed:1.11.0",
      },
      base_commit_sha: null,
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });

    expect(results[0]).toMatchObject({ verifier_type: "command", status: "passed" });
    // The workspace is named, never resolved here. Do not hand the executor a
    // server path: verification then only works for a Run the server itself
    // provisioned.
    expect(calls).toContainEqual({
      command: ["pnpm", "test"],
      target: {
        host_id: "host-1",
        workspace_location_id: "loc-1",
        runtime_tree_key: "codex_cli",
        installation: "managed:1.11.0",
      },
    });
    // And nothing else. Changed-file detection asks the same host the same way
    // when a verifier needs it — but a recipe that declares no git-backed
    // verifier must not send `git diff` and `git status` to that host anyway,
    // twice per Run, which on a paired machine is spawns on someone's laptop.
    expect(calls.map((call) => call.command)).toEqual([["pnpm", "test"]]);
  });

  it("refuses a validation command with an empty quoted argument instead of sending it to the host", async () => {
    const db = new VerificationDb();
    const calls: string[][] = [];
    const engine = new PgVerificationEngine(db, undefined, {
      async run(input) {
        calls.push(input.command);
        return { returncode: 0, stdout: "", stderr: "", timed_out: false };
      },
    });
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: {
            // The host wire refuses an empty argument and answers nothing, so
            // sending this would wait out the command timeout.
            checks: [{ type: "command", command: 'pnpm test -- -t ""' }],
          },
        },
      }),
      execution_target: {
        host_id: "host-1",
        workspace_location_id: "loc-1",
        runtime_tree_key: "codex_cli",
        installation: "managed:1.11.0",
      },
      base_commit_sha: null,
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });

    expect(results[0]).toMatchObject({ verifier_type: "command", status: "error" });
    expect(calls).toEqual([]);
  });

  it("asks the host for changed files when a git-backed verifier declares it", async () => {
    const db = new VerificationDb();
    const calls: string[][] = [];
    const engine = new PgVerificationEngine(db, undefined, {
      async run(input) {
        calls.push(input.command);
        return { returncode: 0, stdout: "src/app.ts\n", stderr: "", timed_out: false };
      },
    });
    await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: { checks: [{ type: "file_changed", path: "*" }] },
        },
      }),
      execution_target: { host_id: "host-1", workspace_location_id: "loc-1" },
      base_commit_sha: "HEAD",
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });
    expect(calls.map((call) => call.slice(0, 2))).toEqual([["git", "diff"], ["git", "status"]]);
  });

  it("names every file a Run changed, inside new directories and across renames", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "rainver-verify-git-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace, stdio: "pipe" });
      git("init", "-q");
      git("-c", "user.email=t@test.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
      mkdirSync(join(workspace, "src"));
      writeFileSync(join(workspace, "src", "a.ts"), "export const a = 1;\n");
      writeFileSync(join(workspace, "src", "keys.pem"), "secret\n");
      git("add", ".");
      git("-c", "user.email=t@test.invalid", "-c", "user.name=t", "commit", "-q", "-m", "files");
      // What the Run did: a file in a directory that did not exist, a rename,
      // and a forbidden file moved away.
      mkdirSync(join(workspace, "secrets"));
      writeFileSync(join(workspace, "secrets", "key.pem"), "secret\n");
      git("mv", "src/a.ts", "src/b.ts");
      git("mv", "src/keys.pem", "src/moved.txt");

      const engine = new PgVerificationEngine(new VerificationDb(), undefined, {
        async run(input) {
          const [command, ...args] = input.command;
          const stdout = execFileSync(command!, args, { cwd: workspace, encoding: "utf8" });
          return { returncode: 0, stdout, stderr: "", timed_out: false };
        },
      });
      const results = await engine.verify({
        run: run({
          contract_snapshot_json: {
            acceptance_criteria_json: {
              checks: [
                { type: "no_forbidden_change", forbidden_paths: ["secrets/key.pem", "src/keys.pem"] },
                { type: "file_changed", path: "secrets/key.pem" },
              ],
            },
          },
        }),
        execution_target: { host_id: "host-1", workspace_location_id: "loc-1" },
        base_commit_sha: null,
        output_json: {},
        materialization_items: [] as RunMaterializationItemSummary[],
      });
      const forbidden = results.find((result) => result.verifier_type === "no_forbidden_change");
      expect(forbidden).toMatchObject({ status: "failed" });
      expect(String(forbidden?.evidence_refs_json)).toContain(JSON.stringify(
        ["secrets/key.pem", "src/a.ts", "src/b.ts", "src/keys.pem", "src/moved.txt"],
      ));
      expect(results.find((result) => result.verifier_type === "file_changed")).toMatchObject({ status: "passed" });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("reports a command verifier unavailable when the run has no host workspace", async () => {
    const db = new VerificationDb();
    const engine = new PgVerificationEngine(db, undefined, {
      async run() {
        throw new Error("must not be asked");
      },
    });
    const results = await engine.verify({
      run: run({
        contract_snapshot_json: {
          acceptance_criteria_json: { checks: [{ type: "command", command: ["pnpm", "test"] }] },
        },
      }),
      execution_target: null,
      base_commit_sha: null,
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });
    expect(results[0]).toMatchObject({ verifier_type: "command", status: "error" });
  });

  it("asks the host whether a required file exists, on either host kind", async () => {
    const db = new VerificationDb();
    const calls: string[][] = [];
    const engine = new PgVerificationEngine(db, undefined, {
      async run(input) {
        calls.push(input.command);
        // `test -e` says no.
        return { returncode: 1, stdout: "", stderr: "", timed_out: false };
      },
    });
    const results = await engine.verify({
      run: run({ contract_snapshot_json: { required_outputs_json: ["file:report.json"] } }),
      execution_target: { host_id: "host-1", workspace_location_id: "loc-1" },
      base_commit_sha: null,
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });

    // Do not `stat` a server path. A paired host's Run cannot be checked that
    // way, and a Run on the built-in host will not have that path either.
    // One question, asked where the workspace actually is.
    expect(calls).toContainEqual(["test", "-e", "report.json"]);
    expect(results[0]).toMatchObject({ verifier_type: "file_exists", status: "failed" });
  });

  it("does not report a missing file when the host never answered", async () => {
    const db = new VerificationDb();
    const engine = new PgVerificationEngine(db, undefined, {
      async run() {
        // An offline host, as `HostCommandVerificationExecutor` reports it.
        return { returncode: 1, stdout: "", stderr: "host_offline", timed_out: false, failure_code: "sandbox_runner_unavailable" as const };
      },
    });
    const results = await engine.verify({
      run: run({ contract_snapshot_json: { required_outputs_json: ["file:report.json"] } }),
      execution_target: { host_id: "host-1", workspace_location_id: "loc-1" },
      base_commit_sha: null,
      output_json: {},
      materialization_items: [] as RunMaterializationItemSummary[],
    });
    // A host that could not be reached learned nothing; calling that a missing
    // file would turn an offline machine into a failing build.
    expect(results[0]).toMatchObject({ verifier_type: "file_exists", status: "error" });
  });
});

// Quoted verification program text is argv data, not a shell command chain.
it('executes quoted Node verification code on a real process without shell interpretation',async()=>{
 const {verifyTaskWorkspace}=await import('../src/modules/runs/verification/engine.js');
 const code='const values=[1,2]; if(values.length!==2 || !(1 < 2 && 2 > 1)) process.exit(1); console.log("verified");';
 const calls:string[][]=[];
 const result=await verifyTaskWorkspace({getPlan:async()=>({...emptyPlan(),profile_test_commands:[process.execPath+" --input-type=module -e '"+code+"'"]})},{run:async input=>{calls.push(input.command);const [file,...args]=input.command;return {returncode:0,stdout:execFileSync(file,args,{encoding:'utf8'}),stderr:'',timed_out:false}}},{run:run(),target:{host_id:'host'},base_commit_sha:'a'.repeat(40)});
 expect(result.status).toBe('passed');expect(calls).toEqual([[process.execPath,'--input-type=module','-e',code]]);
});
it.for([
 ['node -e \"process.exit(0);\"',['node','-e','process.exit(0);']],
 ['pnpm test --testNamePattern=\"two words\" --maxWorkers=1',['pnpm','test','--testNamePattern=two words','--maxWorkers=1']],
 ['python -c \"print(\\\"ok\\\")\"',['python','-c','print(\"ok\")']],
 ['pnpm test src/**/*.test.ts',['pnpm','test','src/**/*.test.ts']],
] as const)('preserves quoted verification arguments: %s',async([input,expected])=>{const {verificationCommandArgv}=await import('../src/modules/runs/verification/commandArgv.js');expect(verificationCommandArgv(input)).toEqual(expected)});
it.for(['pnpm test && pnpm build','pnpm test; pnpm build','pnpm test | cat','pnpm test > result','pnpm test # ignored','MODE=test pnpm test','node -e \"$HOME\"','node -e \"$(id)\"','node -e \"unterminated',"node -e 'unterminated",'pnpm test -- -t \"\"','pnpm test\npnpm build'])('refuses shell interpretation and malformed verification: %s',async command=>{const {verificationCommandArgv}=await import('../src/modules/runs/verification/commandArgv.js');expect(verificationCommandArgv(command)).toBeNull()});
it('keeps explicit argv literal, including JavaScript metacharacters',async()=>{const {verificationCommandArgv}=await import('../src/modules/runs/verification/commandArgv.js');const argv=['node','-e','console.log("$HOME; a && b | c < d > e");'];expect(verificationCommandArgv(argv)).toEqual(argv)});

it('reports stdout errors ahead of stderr warnings and gives repairs bounded redacted output',async()=>{
 const {verifyTaskWorkspace}=await import('../src/modules/runs/verification/engine.js');
 const result=await verifyTaskWorkspace({getPlan:async()=>({...emptyPlan(),profile_test_commands:['pnpm test']})},{run:async()=>({returncode:1,stdout:'Scope: all projects\n[ERR_SQLITE_ERROR] unable to open database file\napi_key=super-secret-value\n',stderr:'[WARN] Directory contains the path delimiter character (:).',timed_out:false})},{run:run(),target:{host_id:'host'},base_commit_sha:'a'.repeat(40),include_diagnostics:true});
 expect(result.checks[0].summary).toContain('[ERR_SQLITE_ERROR] unable to open database file');
 expect(result.checks[0].summary).not.toContain('[WARN]');
 expect(result.checks[0].diagnostics).toContain('stdout:');expect(result.checks[0].diagnostics).toContain('stderr:');
 expect(result.checks[0].diagnostics).toContain('[REDACTED_SECRET]');expect(JSON.stringify(result)).not.toContain('super-secret-value');
});

it('keeps ordinary Task verification free of private command diagnostics',async()=>{
 const {verifyTaskWorkspace}=await import('../src/modules/runs/verification/engine.js');
 const result=await verifyTaskWorkspace({getPlan:async()=>({...emptyPlan(),profile_test_commands:['pnpm test']})},{run:async()=>({returncode:1,stdout:'Error: failed',stderr:'private command output',timed_out:false})},{run:run(),target:{host_id:'host'},base_commit_sha:'a'.repeat(40)});
 expect(result.checks[0]).not.toHaveProperty('diagnostics');
});
