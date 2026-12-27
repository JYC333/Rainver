import { randomUUID } from "node:crypto";
import { cp, link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostLaunchWorkspaceAccess } from "@rainver/protocol";
import * as claudeLogin from "../src/claudeLogin.js";
import { runHostCommand } from "../src/commandRun.js";
import { loadConfig, saveConfig } from "../src/config.js";
import type { LaunchFrame } from "../src/execution.js";
import * as executionWorkspace from "../src/executionWorkspace.js";
import * as locationLease from "../src/locationLease.js";
import { hasLeaseWaiters, isLeaseBusy, worktreeLeaseKey } from "../src/locationLease.js";
import { repositoryLeaseKey } from "../src/repositoryGate.js";
import { checkLocationRepository, taskLeaseKey } from "../src/taskWorktree.js";
import * as readOnlyWorkspace from "../src/readOnlyWorkspace.js";
import * as strictNamespace from "../src/strictNamespace.js";
import * as workspaceAttachments from "../src/workspaceAttachments.js";
import * as worktreePlace from "../src/worktreePlace.js";
import { readWorkspaceLaunch } from "../src/workspaceLaunchIdentity.js";
import * as workspaceTrust from "../src/workspaceTrust.js";
import { workspaceWorktreeKey } from "../src/worktreeIdentity.js";
import {
  at, atTheEnd, atTheLastLook, begin, changeProject, commit, DISOWNED, egress, entryOf, eventually, free, git, hold, input, INPUT, isolated, LATE, launch, lead, linkNotes, namespaced, NO_DIRECTORY, ordinary, READ_ONLY, READ_WRITE, REPOSITORIES, sandbox, settle, setUpLaunches, stop, stopAtWait, STOPS, UNUSABLE, useIt, whilePreparing, worktrees,
  type Late, type Location, type Place,
} from "./support/launches.js";

/**
 * An attachment is prepared and mounted in the repository its own Location led
 * to when the Host took its leases, or not at all.
 */
const CHANGED = "workspace_attachment_repository_changed", STOPPED = "This run was stopped before it started.";
setUpLaunches();

describe("a Run's attachments", () => {

  it.each<[string, () => HostLaunchWorkspaceAccess[], Array<[Location, Place]>]>([
    ["an isolated one leads to a repository the Run does not hold", () => [isolated("at-one")], [["at-one", "spare"]]],
    ["an isolated one leads to the Run's own repository", () => [isolated("at-one")], [["at-one", "work"]]],
    ["an isolated one leads to another's repository", () => [isolated("at-one"), ordinary("at-two")], [["at-one", "two"]]],
    ["two isolated ones lead to each other's repository", () => [isolated("at-one"), isolated("at-two")], [["at-one", "two"], ["at-two", "one"]]],
    ["an ordinary one leads to a repository the Run does not hold", () => [ordinary("at-one")], [["at-one", "spare"]]],
    ["an ordinary one leads to the Run's own repository", () => [ordinary("at-one")], [["at-one", "work"]]],
    ["a directory in no repository leads to one", () => [ordinary("at-notes")], [["at-notes", "spare"]]],
    ["a directory in no repository leads to another such directory", () => [ordinary("at-notes")], [["at-notes", "papers"]]],
  ])("start nothing when %s since its leases were decided", async (_, attachments, moves) => {
    const result = await launch(attachments(), async () => { for (const move of moves) await lead(...move); });
    expect(result).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining(CHANGED) }, ran: false });
    expect(worktrees()).toEqual([0, 0, 0, 0]);
  });

  it("are used when they are where they were, by whatever link, and one workspace may be mounted twice", async () => {
    const one = isolated("at-one"), app = { ...one, mount_location_id: "app", access_mode: "read" as const, execution_workspace: { ...one.execution_workspace, cwd_subpath: "app" } };
    // A read attachment would need a namespace: the grant of the second mount is the first's.
    const result = await launch([one, { ...app, access_mode: "write" }, ordinary("at-two"), ordinary("at-notes")], async () => {
      await lead("at-one", "one", "another-link");
    });
    const root = join(sandbox, "host", "task-worktrees", "at-one", `workspace:${one.execution_workspace.id}:1`);
    expect(result).toMatchObject({ done: { exit_code: 0 }, ran: true, where: "a worktree", paths: [root, join(root, "app"), join(sandbox, "at-two"), join(sandbox, "at-notes")] });
    expect(worktrees()).toEqual([0, 1, 0, 0]);
  });

  it.each(STOPS)("are prepared no further, and the receipts of those that are stay, when the Run is stopped as it %s for the worktree of another", async (when) => {
    const one = isolated("at-one"), two = isolated("at-two");
    const task = (attachment: typeof one) => taskLeaseKey(attachment.workspace_location_id, workspaceWorktreeKey(attachment.execution_workspace));
    const release = hold(worktreeLeaseKey(task(two)));
    const stopped = stopAtWait(when, two, task(two)), run_id = randomUUID(), launched = launch([one, two], undefined, { run_id });
    await stopped;
    release();
    const { id, base_commit } = one.execution_workspace, report = { id, start_commit: base_commit, launch_sequence: 1 };
    expect(await launched).toMatchObject({ done: { exit_code: 1, error: STOPPED, execution_workspace_reports: [report] }, answers: 1, ran: false });
    expect(await readWorkspaceLaunch(run_id, one.execution_workspace)).toMatchObject({ report });
    expect(await readWorkspaceLaunch(run_id, two.execution_workspace)).toBeNull();
    expect(worktrees()).toEqual([0, 1, 0, 0]);
  });

  /** `change` happens before a workspace of this Location is prepared, or after. */
  function preparing(location: Location, change: () => unknown, when: "before" | "after" = "before"): void {
    const { prepareExecutionWorkspace } = executionWorkspace;
    vi.spyOn(executionWorkspace, "prepareExecutionWorkspace").mockImplementation(async (...args) => {
      if (when === "before" && args[1] === location) await change();
      const worktree = await prepareExecutionWorkspace(...args);
      if (when === "after" && args[1] === location) await change();
      return worktree;
    });
  }
  const fail = (error = "workspace_host_offline") => { throw new Error(error); };
  /** A Run that signs in with this machine's own login of Claude Code, in a namespace; `prepared` is what comes of preparing that. */
  async function signingIn(prepared: () => Awaited<ReturnType<typeof claudeLogin.prepareClaudeLogin>>): Promise<Partial<LaunchFrame>> {
    await namespaced();
    const adapter = join(sandbox, "adapter"), dist = join(adapter, "node_modules/@agentclientprotocol/claude-agent-acp/dist"), storage = join(sandbox, "home", ".claude");
    for (const directory of [dist, storage]) await mkdir(directory, { recursive: true });
    await writeFile(join(adapter, "package.json"), "{}");
    await writeFile(join(dist, "../package.json"), "{}");
    await writeFile(join(dist, "index.js"), "");
    await writeFile(join(storage, ".credentials.json"), "{}");
    vi.stubEnv("RAINVER_HOST_ADAPTER_ROOT", adapter);
    vi.stubEnv("HOME", join(sandbox, "home"));
    vi.spyOn(claudeLogin, "prepareClaudeLogin").mockImplementation(async () => prepared());
    return {
      ...READ_ONLY, runtime_key: "claude_code", argv: ["claude-agent-acp"],
      provider_binding: {
        credential_source: "host_login", profile_key: `agents/${randomUUID()}/conversation/${randomUUID()}/claude_code/ambient`, env: {}, files: [], profile_env: { CLAUDE_CONFIG_DIR: ".claude" },
        login_link: { home_subdir: ".claude", credential_file: ".credentials.json", shared_credential_env: "CLAUDE_SECURESTORAGE_CONFIG_DIR" },
      },
    };
  }
  const NONE = [] as const, ONE = ["at-one"] as const, BOTH = ["at-one", "at-two"] as const;
  /**
   * How a Run ends that is given a workspace of `at-one`, a directory of it by
   * another name, one of `at-two` and an ordinary attachment; and which of the
   * two are prepared by then.
   */
  const ENDINGS: Array<[string, () => Partial<LaunchFrame> | void | Promise<Partial<LaunchFrame> | void>, readonly Location[], Record<string, unknown>]> = [
    ["the first cannot be prepared", () => preparing("at-one", () => fail()), NONE, { error: "workspace_host_offline" }],
    ["the second cannot be prepared", () => preparing("at-two", () => fail()), ONE, { error: "workspace_host_offline" }],
    ["it is stopped, and the second cannot be prepared", () => preparing("at-two", () => { stop(); fail(); }), ONE, { error: STOPPED }],
    ["the first lacks the directory attached of it", () => preparing("at-one", () => rm(join(worktreeOf("at-one"), "app"), { recursive: true }), "after"), ONE, { error: "workspace_host_operation_failed" }],
    ["the second lacks the directory attached of it", () => preparing("at-two", () => rm(join(worktreeOf("at-two"), "app"), { recursive: true }), "after"), BOTH, { error: "workspace_host_operation_failed" }],
    ["what is attached of the first is a file", () => preparing("at-one", async () => { const app = join(worktreeOf("at-one"), "app"); await rm(app, { recursive: true }); await writeFile(app, ""); }, "after"), ONE, { error: "workspace_scope_not_a_directory" }],
    ["it is stopped once the second is prepared", () => preparing("at-two", () => stop(), "after"), BOTH, { error: STOPPED }],
    ["it has no command", () => ({ argv: [] }), BOTH, { error: "Empty command." }],
    ["it cannot be signed in", () => signingIn(() => "login_required"), BOTH, { startup_failure: "login_required" }],
    ["it is stopped while it is signed in", () => signingIn(() => { stop(); return "ready"; }), BOTH, { error: STOPPED }],
    ["it cannot be given its tools", () => whilePreparing(async () => fail("no tools")), BOTH, { error: "Could not prepare this Run's ordinary CLI tools: no tools" }],
    ["something else of it fails", () => { vi.spyOn(workspaceTrust, "workspaceTrustArgs").mockRejectedValue(new Error("unforeseen")); }, BOTH, { error: "Host launch preparation failed; inspect local Host log." }],
    ["the ordinary one leads elsewhere right before it would start", () => atTheEnd(() => lead("at-notes", "papers")), BOTH, { error: CHANGED }],
    ["it is stopped right before it would start", () => atTheEnd(() => stop()), BOTH, { error: STOPPED }],
    ["it fails", () => ({ argv: [process.execPath, "-e", "process.exit(3)"] }), BOTH, { exit_code: 3 }],
    ["it succeeds", () => {}, BOTH, { exit_code: 0, error: null }],
  ];
  let ids: Partial<Record<Location, string>> = {};
  const worktreeOf = (location: Location) => join(sandbox, "host", "task-worktrees", location, `workspace:${ids[location]}:1`);
  it.each(ENDINGS)("have the receipts the Host keeps of those prepared in the Run's one answer, when %s", async (_, arrange, prepared, ending) => {
    const one = isolated("at-one"), two = isolated("at-two"), run_id = randomUUID(), places = { "at-one": "one", "at-two": "two" } as const;
    ids = { "at-one": one.execution_workspace.id, "at-two": two.execution_workspace.id };
    const inApp = <T extends typeof one>(attachment: T, mount_location_id: string) => ({ ...attachment, mount_location_id, execution_workspace: { ...attachment.execution_workspace, cwd_subpath: "app" } });
    const uses = await arrange();
    const { done, answers, ran } = await launch([one, inApp(one, "app"), inApp(two, "app-two"), ordinary("at-notes")], undefined, { run_id, ...uses });
    expect({ done, answers, ran }).toMatchObject({ done: { exit_code: 1, ...ending }, answers: 1, ran: "exit_code" in ending });
    const kept = await Promise.all([one, two].map(async ({ execution_workspace }) => (await readWorkspaceLaunch(run_id, execution_workspace))?.report));
    expect(kept.flatMap((report) => report?.workspace_location_id ?? [])).toEqual(prepared);
    if (prepared.length === 0) expect(done).not.toHaveProperty("execution_workspace_reports");
    else expect(done.execution_workspace_reports).toEqual(kept.filter(Boolean));
    expect(worktrees()).toEqual([0, prepared.includes("at-one") ? 1 : 0, prepared.includes("at-two") ? 1 : 0, 0]);
    for (const attachment of [one, two]) {
      const location = attachment.workspace_location_id as keyof typeof places, task = taskLeaseKey(location, workspaceWorktreeKey(attachment.execution_workspace));
      expect([isLeaseBusy(task), isLeaseBusy(worktreeLeaseKey(task))]).toEqual([false, false]);
      if (prepared.includes(location)) expect(await settle(run_id, attachment, 1, places[location])).toMatchObject({ launch_info: { id: attachment.execution_workspace.id, launch_sequence: 1 }, ok: true });
    }
  });

  it("are reported without the worktree the Run itself works in, also when that is attached, when one cannot be prepared", async () => {
    const own = isolated("at-work"), one = isolated("at-one"), run_id = randomUUID();
    preparing("at-two", () => fail());
    const { done, answers, ran } = await launch([own, one, isolated("at-two")], undefined, {
      run_id, workspace: { kind: "location", workspace_location_id: "at-work", execution_workspace: own.execution_workspace },
    });
    expect({ done, answers, ran }).toMatchObject({ done: { exit_code: 1, error: "workspace_host_offline" }, answers: 1, ran: false });
    expect(done.execution_workspace_reports).toEqual([(await readWorkspaceLaunch(run_id, one.execution_workspace))!.report]);
    expect(done).not.toHaveProperty("execution_workspace");
    expect(worktrees()).toEqual([1, 1, 0, 0]);
  });

  it("are given as admitted when an ordinary one leads elsewhere only until another's worktree is prepared", async () => {
    const { prepareExecutionWorkspace } = executionWorkspace;
    vi.spyOn(executionWorkspace, "prepareExecutionWorkspace").mockImplementation(async (...args) => {
      await lead("at-shared", "one");
      return prepareExecutionWorkspace(...args);
    });
    const two = isolated("at-two");
    const result = await launch([ordinary("at-shared"), ordinary("at-notes"), two], () => lead("at-shared", "spare"));
    const root = join(sandbox, "host", "task-worktrees", "at-two", `workspace:${two.execution_workspace.id}:1`);
    expect(result).toMatchObject({ done: { exit_code: 0 }, where: "one", paths: [at("one"), join(sandbox, "at-notes"), root] });
  });

  /** What an ordinary one is given as: a `read` one would take a native Run into a namespace. */
  const grantOf = (uses: Partial<LaunchFrame>) => (uses.isolation ? "read" : "write");

  it("are read-only where that is their grant, also when the Run may write in its own and no worktree is involved", async () => {
    const mounted = await namespaced();
    const argv = [process.execPath, "-e", `const { writeFileSync } = require("node:fs");
      const paths = ["."].concat(JSON.parse(process.env.RAINVER_WORKSPACE_ACCESS).map(({ path }) => path));
      process.stdout.write(JSON.stringify({ paths, where: paths.map((path) => { try { writeFileSync(path + "/new", ""); return "written"; } catch (error) { return error.code; } }).join() }));`];
    const result = await launch([ordinary("at-one", "read"), ordinary("at-two")], undefined, { ...READ_WRITE, argv });
    expect(result).toMatchObject({ done: { exit_code: 0, error: null }, ran: true, ...(process.env.PERSONAL_READONLY_OS === "1" ? { where: "written,EROFS,written" } : {}) });
    const readOnly = (await mounted()).map(([, directory]) => directory);
    expect(readOnly).toContain(at("one"));
    for (const writable of ["work", "two"] as const) expect(readOnly).not.toContain(at(writable));
    vi.mocked(readOnlyWorkspace.probeReadOnlyWorkspace).mockResolvedValue({ supported: false, mechanism: "bwrap-v1", reason: "none here" });
    expect(await launch([ordinary("at-one", "read")], undefined, READ_WRITE))
      .toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("No writable fallback") }, ran: false });
  });

  /** Commits in each directory it was given, its own first, and tells what came of it: whether Git answers there, and whether it could commit. */
  const COMMITS = [process.execPath, "-e", `const { execFileSync } = require("node:child_process"), across = process.argv[1] ? { GIT_DISCOVERY_ACROSS_FILESYSTEM: "1" } : {};
    const git = (cwd, ...args) => { try { execFileSync("git", ["-c", "user.name=Agent", "-c", "user.email=agent@example.test", ...args], { cwd, stdio: "ignore", env: { ...process.env, ...across } }); return true; } catch { return false; } };
    const paths = ["."].concat(JSON.parse(process.env.RAINVER_WORKSPACE_ACCESS).map(({ path }) => path));
    process.stdout.write(JSON.stringify({ paths, where: paths.map((path) => [git(path, "status"), git(path, "commit", "--allow-empty", "-m", "more")].join()).join(" ") }));`];
  const BOTH_WAYS = "true,true", READS = "true,false", NOTHING = "false,false";
  /** Has `at-work` be a directory of the sandbox itself, without a link. */
  async function register(directory: string): Promise<void> {
    const { workspaces, ...config } = (await loadConfig())!;
    await saveConfig({ ...config, workspaces: { ...workspaces, "at-work": join(sandbox, directory) } });
  }
  /** Has `one` keep its repository elsewhere, with `notes` a linked worktree of it. */
  async function separate(repository = "elsewhere"): Promise<void> {
    git(at("one"), "init", "-q", `--separate-git-dir=${join(sandbox, repository)}`);
    await rm(at("notes"), { recursive: true });
    git(at("one"), "worktree", "add", "-q", "--detach", at("notes"));
  }
  it.runIf(process.env.PERSONAL_READONLY_OS === "1").each<[string, Place, () => HostLaunchWorkspaceAccess[], string[]]>([
    ["works in a linked worktree", "notes", () => [ordinary("at-one", "read")], [BOTH_WAYS, READS]],
    ["is given a linked worktree to write in", "two", () => [ordinary("at-one", "read"), ordinary("at-notes")], [BOTH_WAYS, READS, BOTH_WAYS]],
    ["is given a linked worktree to read", "two", () => [ordinary("at-notes", "read")], [BOTH_WAYS, READS]],
    ["is given a linked worktree of its own repository to read", "work", () => [ordinary("at-notes", "read")], [BOTH_WAYS, READS]],
    // To write there would be to write in what it is only to read.
    ["works in a linked worktree of a checkout it is to read", "notes", () => [ordinary("at-one", "read")], [READS, READS]],
    ["is given an isolated workspace of its own repository to read", "one", () => [{ ...isolated("at-one"), access_mode: "read" }], [BOTH_WAYS, READS]],
  ])("leave a Run the Git it had without a namespace when it %s", async (what, place, attachments, expected) => {
    await namespaced();
    await linkNotes();
    await lead("at-work", place);
    if (what.endsWith("it is to read")) await lead("at-one", "work");
    expect(await launch(attachments(), undefined, { ...READ_WRITE, argv: COMMITS })).toMatchObject({ done: { exit_code: 0, error: null }, where: expected.join(" ") });
  });
  it.runIf(process.env.PERSONAL_READONLY_OS === "1").each<[string, Place, () => HostLaunchWorkspaceAccess[], string[]]>([
    ["works in a linked worktree of it", "notes", () => [ordinary("at-one", "read")], [READS, READS]],
    ["is given a linked worktree of it to write in", "two", () => [ordinary("at-one", "read"), ordinary("at-notes")], [BOTH_WAYS, READS, READS]],
    ["is only to read a linked worktree of it", "one", () => [ordinary("at-notes", "read")], [BOTH_WAYS, READS]],
  ])("keep a checkout whose repository is elsewhere as it was given when a Run %s", async (_, place, attachments, expected) => {
    await namespaced();
    await separate();
    await lead("at-work", place);
    expect(await launch(attachments(), undefined, { ...READ_WRITE, argv: COMMITS })).toMatchObject({ done: { exit_code: 0, error: null }, where: expected.join(" ") });
  });
  it.each<[string, () => HostLaunchWorkspaceAccess[], () => unknown]>([
    ["is what a Run works in", () => [ordinary("at-one", "read")], async () => { await separate(); await register("elsewhere"); }],
    ["is in what a Run works in", () => [ordinary("at-one", "read")], () => separate(join("work", "elsewhere"))],
    ["is given to a Run to write in", () => [ordinary("at-one", "read"), ordinary("at-notes")], async () => { await separate(); await rm(join(sandbox, "at-notes")); await symlink(join(sandbox, "elsewhere"), join(sandbox, "at-notes")); }],
  ])("start nothing when the repository of a checkout to read %s", async (_, attachments, change) => {
    await namespaced();
    await change();
    expect(await launch(attachments(), undefined, READ_WRITE)).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("overlaps the Git directory") }, ran: false });
  });
  it.each<[string, Partial<LaunchFrame>]>([["is told to", READ_ONLY], ["is not told whether it may write", {}]])("start a Run that only reads, with the repository of one in what it works in, when it %s", async (_, uses) => {
    await namespaced();
    await separate(join("work", "elsewhere"));
    expect(await launch([ordinary("at-one", "read")], undefined, uses)).toMatchObject({ done: { exit_code: 0, error: null }, ran: true, where: "one" });
  });
  // The rest of the checkout is not there, and Git would take it for deleted.
  it.runIf(process.env.PERSONAL_READONLY_OS === "1").each<[string, Place, string[], string]>([
    ["a checkout", "work", [], NOTHING], ["a linked worktree", "notes", [], NOTHING], ["a checkout, and Git is told to look above it,", "work", ["across"], READS],
  ])("leave a Run without Git to commit with that works below the top of %s", async (_, place, told, expected) => {
    await namespaced();
    await linkNotes();
    await register(join(place, "app"));
    expect(await launch([ordinary("at-one", "read")], undefined, { ...READ_WRITE, argv: [...COMMITS, ...told] })).toMatchObject({ done: { exit_code: 0, error: null }, where: `${expected} ${READS}` });
  });
  it.each<[string, Place, () => HostLaunchWorkspaceAccess[]]>([
    ["its own workspace", "work", () => [ordinary("at-one", "read")]], ["one it is given to write in", "two", () => [ordinary("at-one", "read"), ordinary("at-notes")]],
  ])("start nothing when a file in one to read is by hard link also in %s", async (_, place, attachments) => {
    await namespaced();
    await lead("at-work", place);
    await link(join(at("one"), "app", "a.txt"), join(at(place === "work" ? "work" : "notes"), "same.txt"));
    expect(await launch(attachments(), undefined, READ_WRITE)).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("by hard link") }, ran: false });
  });
  it("to read do not keep a Run from what is its own to write, whatever links are in it", async () => {
    await namespaced();
    // As a package manager installs, and a link into what is attached.
    for (const place of ["work", "papers"] as const) await link(join(at(place), "where"), join(at(place), "again"));
    await lead("at-notes", "papers");
    expect(await launch([ordinary("at-notes", "read")], undefined, READ_WRITE)).toMatchObject({ done: { exit_code: 0, error: null }, where: "papers" });
  });

  it.each<[Location, string, string, Partial<LaunchFrame>]>([
    ["at-one", "stays", "a read-only namespace", READ_ONLY], ["at-shared", "stays", "a read-only namespace", READ_ONLY],
    ["at-one", "leads elsewhere for a while", "a read-only namespace", READ_ONLY], ["at-shared", "leads elsewhere for a while", "a read-only namespace", READ_ONLY],
    ["at-one", "leads elsewhere for a while", "a native Run", {}], ["at-shared", "leads elsewhere for a while", "a native Run", {}],
  ])("are given as admitted, and the input in one can be read, when %s %s while %s is prepared", async (location, moves, _, uses) => {
    const mounted = await namespaced();
    if (moves !== "stays") {
      const { prepareWorkspaceAttachments } = workspaceAttachments;
      vi.spyOn(workspaceAttachments, "prepareWorkspaceAttachments").mockImplementation(async (input) => {
        const prepared = await prepareWorkspaceAttachments(input);
        await lead(location, "spare");
        return prepared;
      });
      atTheEnd(() => lead(location, "one"));
    }
    const attachment = ordinary(location, grantOf(uses)), path = location === "at-shared" ? at("one") : join(sandbox, location);
    const result = await launch([attachment], undefined, { ...uses, ...input(attachment, "app/alias") });
    expect(result).toMatchObject({ done: { exit_code: 0, error: null }, paths: [path], where: "one", read: "input of one" });
    // In a namespace nothing but the mounts is there to be opened; a native Run is given the file's own path, as ever.
    expect(result).toMatchObject({ input: { uri: pathToFileURL(join(uses.isolation ? path : at("one"), "app", INPUT)).href } });
    if (uses.isolation) expect(await mounted()).toContainEqual([path, at("one")]);
  });

  it.each<[string, Partial<LaunchFrame>]>([["native", {}], ["read-only", READ_ONLY]])("start nothing of a %s Run with an input that a link leads out of one", async (_, uses) => {
    await namespaced();
    const attachment = ordinary("at-one", grantOf(uses));
    expect(await launch([attachment], undefined, { ...uses, ...input(attachment, "out/where") }))
      .toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("escapes") }, ran: false });
  });

  it.each<[string, Location, () => unknown, Partial<LaunchFrame>]>([
    ["a registered one leads elsewhere", "at-one", () => lead("at-one", "spare"), {}],
    ["one in the shared root leads elsewhere", "at-shared", () => lead("at-shared", "spare"), {}],
    ["one becomes a repository", "at-notes", () => git(at("notes"), "init", "-q"), {}],
    ["one of a read-only Run leads elsewhere", "at-one", () => lead("at-one", "spare"), READ_ONLY],
  ])("start nothing when %s right before the Run would start", async (_, location, change, uses) => {
    await namespaced();
    let reached = false;
    atTheEnd(async () => { reached = true; expect(egress.size).toBe(uses.isolation ? 1 : 0); await change(); });
    const result = await launch([ordinary(location, grantOf(uses))], undefined, uses);
    expect(result).toMatchObject({ done: { exit_code: 1, error: CHANGED }, ran: false, logs: expect.stringContaining(CHANGED) });
    expect(reached).toBe(true);
  });

  it.each<[string, Partial<LaunchFrame>]>([["native", {}], ["read-only", READ_ONLY]])("are looked at before the last chance to stop a %s Run", async (_, uses) => {
    await namespaced();
    const { refusedUse } = worktreePlace;
    vi.spyOn(worktreePlace, "refusedUse").mockImplementation((uses) => refusedUse(uses).finally(stop));
    const stopped = { done: { exit_code: 1, error: STOPPED }, ran: false };
    expect(await launch([ordinary("at-one", grantOf(uses))], undefined, uses)).toMatchObject(stopped);
    atTheEnd(() => lead("at-one", "spare"));
    expect(await launch([ordinary("at-one", grantOf(uses))], undefined, uses)).toMatchObject(stopped);
    const two = { ...isolated("at-two"), access_mode: "read" as const };
    ids = { "at-two": two.execution_workspace.id };
    atTheEnd(() => rm(join(worktreeOf("at-two"), ".git")));
    const { done, ran } = await launch([two], undefined, uses);
    expect({ done, ran }).toMatchObject({ ...stopped, done: { ...stopped.done, execution_workspace_reports: [{ id: two.execution_workspace.id }] } });
  });

  /**
   * `at-one`'s worktree by `app` in it, and by all of it under another name, and
   * `at-two`'s: how a Run ends that is given them when `change` happens. Both
   * are prepared by then, and are reported once each.
   */
  async function given(change: () => unknown, when: Late, uses: Partial<LaunchFrame> = {}, access_mode: "read" | "write" = "write") {
    const one = { ...isolated("at-one"), access_mode }, two = { ...isolated("at-two"), access_mode }, run_id = randomUUID();
    ids = { "at-one": one.execution_workspace.id, "at-two": two.execution_workspace.id };
    let granted: number | undefined;
    LATE[when](async () => { granted = egress.size; await change(); });
    const { done, answers, ran, paths, where } = await launch([{ ...one, execution_workspace: { ...one.execution_workspace, cwd_subpath: "app" } }, { ...one, mount_location_id: "all" }, two], undefined, { run_id, argv, ...uses });
    const kept = await Promise.all([one, two].map(async ({ execution_workspace }) => (await readWorkspaceLaunch(run_id, execution_workspace))!.report));
    expect({ answers, reports: done.execution_workspace_reports }).toEqual({ answers: 1, reports: kept });
    return { done, ran, paths, where, granted };
  }
  /** Tells what is in each it was given. `RAINVER_WORKSPACE_ACCESS` */
  const argv = [process.execPath, "-e", `const paths = JSON.parse(process.env.RAINVER_WORKSPACE_ACCESS).map(({ path }) => path);
    process.stdout.write(JSON.stringify({ paths, where: paths.map((path) => require("node:fs").readdirSync(path).includes("a.txt")).join() }));`];
  const GIVEN = () => ({ done: { exit_code: 0, error: null }, ran: true, paths: [join(worktreeOf("at-one"), "app"), worktreeOf("at-one"), worktreeOf("at-two")], where: "true,false,false" });
  const notGiven = (error: string) => ({ done: { exit_code: 1, error }, ran: false });
  const ENTRY = "execution_workspace_attachment_git_entry_unverified", TIMES = Object.keys(LATE) as Late[];

  it.each(TIMES.flatMap((when) => [
    ...DISOWNED.map(([what, change]) => [`of the first ${what}`, when, () => change(worktreeOf("at-one"), "one"), ENTRY] as const),
    ...[...DISOWNED, ...UNUSABLE].map(([what, change]) => [`of the second ${what}`, when, () => change(worktreeOf("at-two"), "two"), ENTRY] as const),
    ...NO_DIRECTORY.map(([what, change]) => [`the directory in one ${what}`, when, () => change(join(worktreeOf("at-one"), "app")), CHANGED] as const),
  ]))("start nothing when %s %s", async (_, when, change, error) => {
    expect(await given(change, when)).toMatchObject(notGiven(error));
  });

  const MODES: Array<[string, Partial<LaunchFrame>, "read" | "write", boolean]> = [
    ["a read-only Run", READ_ONLY, "read", false], ["a Run that may write only in its own", READ_WRITE, "read", false],
    ["a Run on a strict Host", READ_WRITE, "write", true],
  ];
  it.each(MODES)("start nothing of %s, and its way out is closed, when one is not what it was right before", async (_, uses, access, strict) => {
    await namespaced();
    if (strict) await saveConfig({ ...(await loadConfig())!, trust: "strict" });
    for (const [change, error] of [[async () => rm(join(await entryOf(worktreeOf("at-two")), "commondir")), ENTRY], [() => NO_DIRECTORY[0]![1](join(worktreeOf("at-one"), "app")), CHANGED]] as const)
      expect(await given(change, "once Git has answered for the last time", uses, access)).toMatchObject({ ...notGiven(error), granted: 1 });
  });

  it.each(TIMES)("are given when their Locations lead elsewhere, one is used and the directory in it becomes a repository, %s", async (when) => {
    const result = await given(async () => {
      for (const location of ["at-one", "at-two"] as const) await lead(location, "spare");
      await useIt(worktreeOf("at-one"));
      await changeProject(worktreeOf("at-two"));
      git(join(worktreeOf("at-one"), "app"), "init", "-q");
    }, when);
    expect(result).toMatchObject(GIVEN());
  });

  it("are held to where they are in the worktree the Run itself works in, whose Git is mounted for that alone", async () => {
    await namespaced();
    const own = isolated("at-work"), two = { ...isolated("at-two"), access_mode: "read" as const }, built = vi.spyOn(strictNamespace, "buildStrictNamespaceCommand");
    ids = { "at-work": own.execution_workspace.id, "at-two": two.execution_workspace.id };
    const app = { ...own, mount_location_id: "app", execution_workspace: { ...own.execution_workspace, cwd_subpath: "app" } };
    const run = () => launch([app, two, { ...two, mount_location_id: "again" }], undefined, { argv, ...READ_WRITE, workspace: { kind: "location", workspace_location_id: "at-work", execution_workspace: own.execution_workspace } });
    const root = worktreeOf("at-work"), other = worktreeOf("at-two");
    expect(await run()).toMatchObject({ done: { exit_code: 0, error: null }, paths: [join(root, "app"), other, other] });
    const { binds } = built.mock.lastCall![0], mounted = Object.fromEntries(binds.map(({ path, access }) => [path, access]));
    expect(mounted).toMatchObject({
      [root]: "read_write", [join(root, "app")]: "read_write", [join(at("work"), ".git")]: "read_only", [await entryOf(root)]: "read_write",
      [other]: "read_only", [join(at("two"), ".git")]: "read_only", [await entryOf(other)]: "read_only",
    });
    for (const once of [await entryOf(root), await entryOf(other)]) expect(binds.filter(({ path }) => path === once)).toHaveLength(1);
    atTheLastLook(() => NO_DIRECTORY[0]![1](join(root, "app")));
    expect(await run()).toMatchObject(notGiven(CHANGED));
    // Its own comes first.
    atTheLastLook(async () => { for (const each of [root, other]) await rm(join(each, ".git")); });
    git(root, "checkout", "-q", "--", "app");
    expect(await run()).toMatchObject(notGiven("execution_workspace_git_entry_unverified"));
  });
});

describe("a command's attachments", () => {
  const one = randomUUID(), two = randomUUID();
  const worktree = (location: Location, id: string) => join(sandbox, "host", "task-worktrees", location, `workspace:${id}:1`);
  /** Leads the Location to another repository that knows its worktree too, and the worktree to that. */
  async function move(location: Location, id: string, place: Place): Promise<void> {
    await lead(location, place);
    const pointer = join(worktree(location, id), ".git");
    await writeFile(pointer, (await readFile(pointer, "utf8")).replace(/^gitdir: .*\/\.git\//, () => `gitdir: ${at(place)}/.git/`));
  }
  /** Every repository has an entry for each worktree, which is `one`'s or `two`'s. */
  beforeEach(async () => {
    const check = await checkLocationRepository(at("work"));
    if (check.kind !== "repository") throw new Error("fixture");
    for (const [location, id] of [["at-one", one], ["at-two", two]] as const)
      await executionWorkspace.prepareExecutionWorkspace(check.repo, location, { id, generation: 1, base_commit: commit }, "checked-run");
    for (const copy of REPOSITORIES.slice(1)) {
      await rm(at(copy), { recursive: true });
      await cp(at("work"), at(copy), { recursive: true });
    }
    await move("at-one", one, "one");
    await move("at-two", two, "two");
  });

  const command = (attachments = [isolated("at-one", one), isolated("at-two", two)]) => begin("command", runHostCommand({
    request_id: "command", timeout_seconds: 10, workspace: { kind: "location", workspace_location_id: "at-work" },
    workspace_access: attachments, command: ["/bin/sh", "-c", "echo ran"],
  }));
  /** Runs it with `meanwhile` happening while it waits for a repository, after it has decided which ones to hold. */
  async function waiting(meanwhile: () => Promise<unknown>) {
    const release = hold(repositoryLeaseKey(join(at("work"), ".git"))), result = command();
    await eventually(() => expect(hasLeaseWaiters()).toBe(true));
    await meanwhile();
    release();
    return { ...await result, free: free() };
  }

  it.each<[string, () => Promise<unknown>]>([
    ["one leads to a repository the command does not hold", () => move("at-one", one, "spare")],
    ["one leads to the command's own repository", () => move("at-one", one, "work")],
    ["one leads to another's repository", () => move("at-one", one, "two")],
    ["they lead to each other's repository", async () => { await move("at-one", one, "two"); await move("at-two", two, "one"); }],
  ])("start nothing when %s since it decided what to hold", async (_, change) => {
    expect(await waiting(change)).toEqual({ exit_code: 1, stdout: "", stderr: "", timed_out: false, error: `Error: ${CHANGED}`, free: true });
  });

  it("are used when they are where they were, by whatever link", async () => {
    expect(await waiting(() => lead("at-one", "one", "another-link"))).toMatchObject({ exit_code: 0, error: null, stdout: "ran\n", free: true });
  });

  it("are identified once the command is let into its Locations, so it holds the repositories they lead to then", async () => {
    const { enterLocations } = locationLease;
    vi.spyOn(locationLease, "enterLocations").mockImplementation(async (ids) => {
      await move("at-one", one, "spare");
      return enterLocations(ids);
    });
    // Finding the worktrees is what the command does with everything held, before it starts.
    const { existingWorkspaceAttachments } = workspaceAttachments;
    let held: Record<string, boolean> = {};
    vi.spyOn(workspaceAttachments, "existingWorkspaceAttachments").mockImplementation((...args) => {
      held = Object.fromEntries(REPOSITORIES.map((place) => [place, !free([place], [])]));
      return existingWorkspaceAttachments(...args);
    });
    expect(await command()).toMatchObject({ exit_code: 0, error: null, stdout: "ran\n" });
    expect(held).toEqual({ work: true, one: false, two: true, spare: true });
    expect(free()).toBe(true);
  });

  it("are never the checkout: one without its worktree, or naming none, is refused", async () => {
    expect(await command([ordinary("at-one")] as never)).toMatchObject({ exit_code: 1, stdout: "", error: expect.stringContaining("execution_workspace_attachment_reference_required") });
    await rm(worktree("at-one", one), { recursive: true });
    expect(await command()).toMatchObject({ exit_code: 1, stdout: "", error: expect.stringContaining("execution_workspace_attachment_missing") });
    expect(free()).toBe(true);
  });
});
