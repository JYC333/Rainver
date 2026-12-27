import { randomUUID } from "node:crypto";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_CWD_PLACEHOLDER, type HostLaunchWorkspaceAccess } from "@rainver/protocol";
import { loadConfig, saveConfig } from "../src/config.js";
import type { LaunchFrame } from "../src/execution.js";
import * as executionWorkspace from "../src/executionWorkspace.js";
import { forgetWorkspace } from "../src/remoteWorkspaceOps.js";
import { worktreeLeaseKey } from "../src/locationLease.js";
import * as locationPlace from "../src/locationPlace.js";
import * as taskWorktree from "../src/taskWorktree.js";
import * as workspaceReview from "../src/workspaceReview.js";
import * as workspaceScope from "../src/workspaceScope.js";
import { workspaceWorktreeKey } from "../src/worktreeIdentity.js";
import {
  at, atTheEnd, changeProject, commit, delivered, DISOWNED, egress, free, git, hold, input, isolated, LATE, launch, lead, named, namespaced, NO_DIRECTORY, READ_ONLY, sandbox, settle, setUpLaunches, stop, stopAtWait, STOPS, UNUSABLE, whilePreparing, worktrees,
  type Late, type Location, type Place,
} from "./support/launches.js";

/**
 * A review reads the worktree it was sent to, of the repository its Location
 * was registered as when it was launched and still is, or it does not start.
 */
setUpLaunches();

const { prepareExecutionWorkspace } = executionWorkspace, { checkLocationRepository, taskLeaseKey } = taskWorktree;

describe("a review", () => {
  const UNAVAILABLE = { done: { exit_code: 1, error: "execution_workspace_review_unavailable" }, ran: false };
  const id = randomUUID();
  let root = "", reviewed = "", lease = "";
  const review = (uses: Partial<LaunchFrame> = {}, cwd_subpath?: string): Partial<LaunchFrame> => ({
    workspace_location_id: "at-work", ...READ_ONLY, ...uses,
    workspace: { kind: "location", workspace_location_id: "at-work", execution_workspace: { id, generation: 1, base_commit: reviewed, review_commit: reviewed, ...(cwd_subpath ? { cwd_subpath } : {}) } },
  });
  /** Its worktree is one commit ahead of what any other worktree of the repository starts from. */
  beforeEach(async () => {
    await namespaced();
    const ref = isolated("at-work", id).execution_workspace, check = await checkLocationRepository(at("work"));
    if (check.kind !== "repository") throw new Error("fixture");
    ({ root } = await prepareExecutionWorkspace(check.repo, "at-work", ref, "coordinator"));
    lease = taskLeaseKey("at-work", workspaceWorktreeKey(ref));
    await writeFile(join(root, "where"), "under review");
    await writeFile(join(root, "app", "a.txt"), "reviewed\n");
    git(root, "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "-a", "-m", "saved");
    reviewed = git(root, "rev-parse", "HEAD");
  });

  it("reads the worktree that is there, and its input there", async () => {
    expect(await launch([], undefined, review(input(named("at-work"), "where")))).toMatchObject({ done: { exit_code: 0, error: null }, cwd: root, read: "under review" });
  });

  const register = async (place: Place, location: Location = "at-work") => { const config = (await loadConfig())!; await saveConfig({ ...config, workspaces: { ...config.workspaces, [location]: at(place) } }); };
  const MOVES: Array<[string, () => unknown]> = [
    ["leads to another repository", () => lead("at-work", "spare")],
    ["is registered as another repository", () => register("spare")],
    ["is unregistered", () => forgetWorkspace("at-work")],
  ];
  // The server records a refusal by its exact name, so nothing may follow it.
  it.each(MOVES)("does not start when its Location %s while it waits", async (_, move) => {
    // The copy has the branch under review too: nothing but whose it is tells them apart.
    git(at("work"), "push", "-q", at("spare"), git(root, "branch", "--show-current"));
    expect(await launch([], move, review(), lease)).toMatchObject(UNAVAILABLE);
  });
  it.each(MOVES)("does not start when its Location %s right before it would", async (_, move) => {
    let granted: number | undefined;
    atTheEnd(async () => { granted = egress.size; await move(); });
    expect(await launch([], undefined, review())).toMatchObject(UNAVAILABLE);
    expect(granted).toBe(1);
  });
  it("does not start when what it works in is led out of its worktree right before it would", async () => {
    whilePreparing(async () => { await rm(join(root, "app"), { recursive: true }); await symlink(at("spare"), join(root, "app")); });
    expect(await launch([], undefined, review({}, "app"))).toMatchObject(UNAVAILABLE);
  });

  /**
   * As a server dispatches one that binds a fork to its repository's other
   * names, as every one did once: `at-one` is what the subdirectory it works in
   * is known by, and the root and another name of that, `at-two`, are attached.
   */
  const SCRIPT = `
    const { readFileSync } = require("node:fs"), { fileURLToPath } = require("node:url"), git = (...args) => require("node:child_process").execFileSync("git", args, { encoding: "utf8" }).trim();
    const prompt = readFileSync(0, "utf8"), input = prompt ? JSON.parse(prompt) : null;
    process.stdout.write(JSON.stringify({
      cwd: process.argv[1], input, read: input && readFileSync(fileURLToPath(input.uri), "utf8"),
      paths: JSON.parse(process.env.RAINVER_WORKSPACE_ACCESS ?? "[]").map(({ path }) => path), where: [git("rev-parse", "--show-toplevel"), git("status", "--porcelain"), git("rev-parse", "HEAD")].join(),
    }));`;
  const shown = { argv: [process.execPath, "-e", SCRIPT, REMOTE_CWD_PLACEHOLDER] };
  /** The fork of a dispatch, by the root and by the subdirectory `below`. */
  const bound = (below = "app", fork = { ...isolated("at-work"), access_mode: "read" as const }): HostLaunchWorkspaceAccess[] =>
    [fork, { ...fork, mount_location_id: "at-two", execution_workspace: { ...fork.execution_workspace, cwd_subpath: below } }];
  const forkOf = (attachments: HostLaunchWorkspaceAccess[]) => join(sandbox, "host", "task-worktrees", "at-work", `workspace:${attachments[0]!.execution_workspace!.id}:1`);
  const save = (cwd: string, message: string, what = ".") => { git(cwd, "add", what); git(cwd, "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "-m", message); return git(cwd, "rev-parse", "HEAD"); };

  it.each<[string, Location, string, string]>([
    ["the root", "at-work", "where", "under review"], ["its subdirectory", "at-one", "a.txt", "reviewed\n"], ["the root, below it", "at-work", "app/a.txt", "reviewed\n"], ["another name of the subdirectory", "at-two", "a.txt", "reviewed\n"],
  ])("in a subdirectory reads an input by %s in the worktree under review, whose Git it can use", async (_, location, path, read) => {
    const mounted = await namespaced(), attachments = bound();
    expect(await launch(attachments, undefined, review({ workspace_location_id: "at-one", ...input(named(location), path), ...shown }, "app"))).toMatchObject({
      done: { exit_code: 0, error: null }, cwd: join(root, "app"), read, where: [root, "", reviewed].join(), paths: [root, join(root, "app")],
      input: { uri: pathToFileURL(join(root, location === "at-work" ? "" : "app", path)).href },
    });
    // What the server bound is there for it to save, and the Run has nothing of it.
    expect(git(forkOf(attachments), "rev-parse", "HEAD")).toBe(commit);
    expect((await mounted()).flat()).not.toContain(forkOf(attachments));
    expect(delivered).toMatchObject([{ git_after: { head: reviewed } }]);
    // The tree it read, compared in a namespace too.
    if (process.env.PERSONAL_READONLY_OS === "1") expect(delivered).toMatchObject([{ diff: "", workspace_tree_before: git(root, "rev-parse", "HEAD^{tree}") }]);
  });

  it("works in its subdirectory, and sees all of the repository, with nothing attached", async () => {
    expect(await launch([], undefined, review({ workspace_location_id: "at-one", ...input(named("at-work"), "where"), ...shown }, "app")))
      .toMatchObject({ done: { exit_code: 0, error: null }, cwd: join(root, "app"), read: "under review", where: [root, "", reviewed].join(), paths: [] });
    expect(worktrees()).toEqual([1, 0, 0, 0]);
  });

  it("starts again with the fork its first launch had, and reports that one's launch each time", async () => {
    const attachments = bound(), id = randomUUID();
    for (const sequence of [1, 2]) {
      const { done } = await launch(attachments, undefined, { ...review(shown), run_id: id });
      expect(done).toMatchObject({ exit_code: 0, execution_workspace_reports: [{ id: attachments[0]!.execution_workspace!.id, start_commit: commit, launch_sequence: sequence }] });
      expect(done).not.toHaveProperty("execution_workspace");
    }
    expect(git(root, "rev-parse", "HEAD")).toBe(reviewed);
  });

  it("does not prepare the worktree it reads when that is attached itself", async () => {
    const itself = { ...isolated("at-work", id), access_mode: "read" as const };
    const { done, paths } = await launch([itself], undefined, review(shown));
    expect({ done, paths }).toMatchObject({ done: { exit_code: 0 }, paths: [root] });
    expect(done).not.toHaveProperty("execution_workspace_reports");
  });

  it("reads a directory that only the version under review has", async () => {
    await mkdir(join(root, "later"));
    await writeFile(join(root, "later", "a.txt"), "later\n");
    reviewed = save(root, "later");
    expect(await launch(bound("later"), undefined, review({ ...input(named("at-two"), "a.txt"), ...shown })))
      .toMatchObject({ done: { exit_code: 0, error: null }, read: "later\n", paths: [root, join(root, "later")] });
  });

  /** A directory that the fork's version has and the one under review does not: `bound("later", fork)` attaches it. */
  const forkWithLater = async () => {
    await mkdir(join(at("work"), "later"));
    await writeFile(join(at("work"), "later", "a.txt"), "later\n");
    const fork = isolated("at-work"), base_commit = save(at("work"), "later", "later");
    return { ...fork, access_mode: "read" as const, execution_workspace: { ...fork.execution_workspace, base_commit } };
  };

  // The server settles that fork by its launch alone, and keeps its slot from later ones until then.
  it.each([["after the root", [0, 1]], ["before the root", [1, 0]], ["alone", [1]]])("does not start with a directory attached, %s, that the version under review does not have, and launches the fork bound to it once, to be settled", async (_, order) => {
    const all = bound("later", await forkWithLater()), attachments = order.map((index) => all[index]!), { id, base_commit } = attachments[0]!.execution_workspace!;
    const run_id = randomUUID(), prepare = vi.spyOn(executionWorkspace, "prepareExecutionWorkspace"), looked = vi.spyOn(workspaceScope, "scopedDirectory");
    const report = { id, start_commit: base_commit, launch_sequence: 1 };
    expect(await launch(attachments, undefined, { ...review(shown), run_id })).toMatchObject({ ...UNAVAILABLE, done: { ...UNAVAILABLE.done, execution_workspace_reports: [report] } });
    expect(prepare).toHaveBeenCalledTimes(1);
    // It was known before.
    const later = looked.mock.calls.flatMap(([, subpath], index) => (subpath === "later" ? [looked.mock.invocationCallOrder[index]!] : []));
    expect(later).toHaveLength(1);
    expect(later[0]).toBeLessThan(prepare.mock.invocationCallOrder[0]!);
    expect(worktrees()).toEqual([2, 0, 0, 0]);
    expect(await settle(run_id, attachments[0]!, 1)).toMatchObject({ launch_info: report, ok: true, commit: base_commit });
    expect(git(root, "rev-parse", "HEAD")).toBe(reviewed);
  });

  /** A fork that cannot be prepared, and what happens while that is found out. */
  const failing = (change: () => unknown = () => {}) =>
    vi.spyOn(executionWorkspace, "prepareExecutionWorkspace").mockImplementationOnce(async () => { await change(); throw new Error("workspace_checkout_forbidden_path"); });
  /**
   * What such a refused review is launched with: the fork of its own repository, by both names (`own`), and that of
   * another (`other`), by a directory that is where that is registered and not in the version its fork starts from.
   */
  const forks = async () => {
    await mkdir(join(at("one"), "unsaved"));
    const fork = isolated("at-one");
    return { own: bound("later", await forkWithLater()), other: [{ ...fork, access_mode: "read" as const, execution_workspace: { ...fork.execution_workspace, cwd_subpath: "unsaved" } }] };
  };
  const reportOf = ([{ execution_workspace }]: HostLaunchWorkspaceAccess[]) => ({ id: execution_workspace!.id, start_commit: execution_workspace!.base_commit, launch_sequence: 1 });
  const ORDERS: Array<["own" | "other", "own" | "other"]> = [["own", "other"], ["other", "own"]];

  it.each(ORDERS)("does not start for that reason, and launches each fork bound to it to be settled, %s before %s, whether or not what is attached is in it", async (...order) => {
    const all = await forks(), run_id = randomUUID(), looked = vi.spyOn(workspaceScope, "scopedDirectory");
    const { done, ran, logs } = await launch(order.flatMap((name) => all[name]), undefined, { ...review(shown), run_id });
    expect({ done, ran }).toMatchObject({ ...UNAVAILABLE, done: { ...UNAVAILABLE.done, execution_workspace_reports: order.map((name) => reportOf(all[name])) } });
    expect(logs).not.toContain("was not launched");
    // Nothing is given of them, so nothing is looked up in them.
    expect(looked.mock.calls.map(([, subpath]) => subpath)).not.toContain("unsaved");
    expect(worktrees()).toEqual([2, 1, 0, 0]);
    expect(await settle(run_id, all.own[0]!, 1)).toMatchObject({ launch_info: reportOf(all.own), ok: true, commit: reportOf(all.own).start_commit });
    expect(await settle(run_id, all.other[0]!, 1, "one")).toMatchObject({ launch_info: reportOf(all.other), ok: true, commit });
  });
  it.each(ORDERS)("does not start for that reason when the fork of %s cannot be prepared, which is tried once, and launches that of %s", async (failed, healthy) => {
    const all = await forks(), run_id = randomUUID(), prepare = failing();
    const { done, ran, logs } = await launch([...all[failed], ...all[healthy]], undefined, { ...review(shown), run_id });
    expect({ done, ran }).toMatchObject(UNAVAILABLE);
    expect(done.execution_workspace_reports).toMatchObject([reportOf(all[healthy])]);
    expect(done.execution_workspace_reports).toHaveLength(1);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(logs.split("\n").filter((line) => line.includes("was not launched"))).toEqual([expect.stringMatching(new RegExp(`${reportOf(all[failed]).id}.*workspace_checkout_forbidden_path`))]);
    expect(await settle(run_id, all[healthy][0]!, 1, healthy === "own" ? "work" : "one")).toMatchObject({ launch_info: reportOf(all[healthy]), ok: true });
  });
  it("does not launch another fork in the repository of one that could not be prepared", async () => {
    await lead("at-two", "work");
    const { own } = await forks(), prepare = failing();
    const { done, logs } = await launch([...own, { ...isolated("at-two"), access_mode: "read" }], undefined, review(shown));
    expect(done).toMatchObject(UNAVAILABLE.done);
    expect(done).not.toHaveProperty("execution_workspace_reports");
    expect(logs).toContain("execution_workspace_overlapping_aliases_require_canonical_location");
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  it.each<[string, () => unknown, string]>([
    ["it is stopped", () => stop(), "This run was stopped before it started."],
    ["its Location is unregistered", () => forgetWorkspace("at-work"), UNAVAILABLE.done.error],
    ["the Location of that is unregistered", () => forgetWorkspace("at-one"), UNAVAILABLE.done.error],
  ])("launches no further fork once %s", async (_, change, error) => {
    const { own, other } = await forks(), prepare = failing(change);
    const { done, ran } = await launch([...own, ...other], undefined, review(shown));
    expect({ done, ran }).toMatchObject({ done: { exit_code: 1, error }, ran: false });
    expect(done).not.toHaveProperty("execution_workspace_reports");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(worktrees()).toEqual([1, 0, 0, 0]);
  });
  /** Three forks, of a repository each: that under review, `at-one`'s and `at-two`'s. Of the second, `change` happens once Git has answered for it. */
  const WHILE_ASKED: Array<[string, () => unknown, Array<"work" | "one" | "two">, string]> = [
    ["nothing changes", () => {}, ["work", "one", "two"], UNAVAILABLE.done.error],
    ["it is stopped", () => stop(), ["work"], "This run was stopped before it started."],
    ["its Location is unregistered", () => forgetWorkspace("at-work"), ["work"], UNAVAILABLE.done.error],
    ["the Location of the fork is unregistered", () => forgetWorkspace("at-one"), ["work", "two"], UNAVAILABLE.done.error],
    ["the Location of the fork is registered as another repository", () => register("two", "at-one"), ["work", "two"], UNAVAILABLE.done.error],
    ["the Location of the fork leads to another repository", () => lead("at-one", "spare"), ["work", "two"], UNAVAILABLE.done.error],
  ];
  it.each(WHILE_ASKED)("launches the forks that are still to be, and reports them, when %s while Git is asked of one", async (_, change, launched, error) => {
    const { own, other } = await forks(), run_id = randomUUID(), prepare = vi.spyOn(executionWorkspace, "prepareExecutionWorkspace");
    const all = { work: own, one: other, two: [{ ...isolated("at-two"), access_mode: "read" as const }] };
    let asked = 0;
    vi.spyOn(taskWorktree, "checkLocationRepository").mockImplementation(async (path) => {
      const check = await checkLocationRepository(path);
      if (check.kind === "repository" && check.repo.root === at("one") && asked++ === 0) await change();
      return check;
    });
    const { done, ran, logs } = await launch([...all.work, ...all.one, ...all.two], undefined, { ...review(shown), run_id });
    expect({ done, ran }).toMatchObject({ done: { exit_code: 1, error }, ran: false });
    expect(asked).toBeGreaterThan(0);
    expect(done.execution_workspace_reports).toMatchObject(launched.map((place) => reportOf(all[place])));
    expect(prepare).toHaveBeenCalledTimes(launched.length);
    expect(worktrees()).toEqual([2, launched.includes("one") ? 1 : 0, launched.includes("two") ? 1 : 0, 0]);
    expect(logs.includes(`${all.one[0]!.execution_workspace!.id} of the refused review was not launched: workspace_attachment_repository_changed`)).toBe(launched.join() === "work,two");
    for (const place of launched) expect(await settle(run_id, all[place][0]!, 1, place)).toMatchObject({ launch_info: reportOf(all[place]), ok: true });
  });
  /** What is done for the second of two forks, in order, and what of it is begun when the Run is stopped during a step. */
  const STEPS = ["the first is launched", "what is registered is read", "Git is asked of it", "it is looked at last"];
  it.each(STEPS.map((step, index) => [step, STEPS.slice(1, index + 1)] as const))("begins nothing more for a further fork, and reports the one before it, when it is stopped while %s", async (stoppedAt, begun) => {
    const { own, other } = await forks(), attachments = [own[1]!, ...other], run_id = randomUUID();
    const { registeredWorkspaces, lookAgain } = locationPlace, seen: string[] = [];
    let launched = false;
    const step = async <T>(name: string, work: Promise<T>): Promise<T> => {
      if (launched) seen.push(name);
      const result = await work;
      if (launched && name === stoppedAt) stop();
      return result;
    };
    const prepare = vi.spyOn(executionWorkspace, "prepareExecutionWorkspace").mockImplementation(async (...args) => {
      const worktree = await prepareExecutionWorkspace(...args);
      launched = true;
      if (stoppedAt === STEPS[0]) stop();
      return worktree;
    });
    vi.spyOn(locationPlace, "registeredWorkspaces").mockImplementation(() => step(STEPS[1]!, registeredWorkspaces()));
    vi.spyOn(taskWorktree, "checkLocationRepository").mockImplementation((path) => step(STEPS[2]!, checkLocationRepository(path)));
    vi.spyOn(locationPlace, "lookAgain").mockImplementation((places) => step(STEPS[3]!, lookAgain(places)));
    const { done, ran } = await launch(attachments, undefined, { ...review(shown), run_id });
    expect(seen).toEqual(begun);
    expect({ done, ran }).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started." }, ran: false });
    expect(done.execution_workspace_reports).toMatchObject([reportOf(own)]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(worktrees()).toEqual([2, 0, 0, 0]);
    expect(await settle(run_id, own[1]!, 1)).toMatchObject({ launch_info: reportOf(own), ok: true });
  });
  it.each(STOPS)("launches no further fork, and reports the one before it, when it is stopped as it %s for the worktree of that", async (when) => {
    const { own, other } = await forks(), task = taskLeaseKey("at-one", workspaceWorktreeKey(other[0]!.execution_workspace));
    const release = hold(worktreeLeaseKey(task)), run_id = randomUUID();
    const stopped = stopAtWait(when, other[0]!, task), launched = launch([own[1]!, ...other], undefined, { ...review(shown), run_id });
    await stopped;
    release();
    expect(await launched).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started.", execution_workspace_reports: [reportOf(own)] }, ran: false });
    expect(worktrees()).toEqual([2, 0, 0, 0]);
    expect(await settle(run_id, own[1]!, 1)).toMatchObject({ launch_info: reportOf(own), ok: true });
  });
  it("does not start, for its own reason, when another repository's fork lacks what is attached of it and it lacks nothing itself", async () => {
    const { other } = await forks();
    expect(await launch([...other, ...bound()], undefined, review(shown))).toMatchObject({ done: { exit_code: 1, error: "workspace_host_operation_failed" }, ran: false });
  });

  /** What happens with the version under review verified and its leases held, before an attachment is prepared. */
  const onceVerified = (change: () => unknown) => {
    const { verifyWorkspaceReviewBasis } = workspaceReview;
    vi.spyOn(workspaceReview, "verifyWorkspaceReviewBasis").mockImplementationOnce(async (...args) => { const refusal = await verifyWorkspaceReviewBasis(...args); await change(); return refusal; });
  };

  it.each(MOVES)("does not start, and prepares nothing, when its Location %s before its attachments are prepared", async (_, move) => {
    const prepare = failing();
    onceVerified(move);
    expect(await launch(bound(), undefined, review(shown))).toMatchObject(UNAVAILABLE);
    expect(prepare).not.toHaveBeenCalled();
    expect(worktrees()).toEqual([1, 0, 0, 0]);
  });
  it.each(MOVES)("does not start, for that reason alone, when its Location %s while an attachment fails to be prepared", async (_, move) => {
    const prepare = failing(move);
    expect(await launch(bound(), undefined, review(shown))).toMatchObject(UNAVAILABLE);
    expect(prepare).toHaveBeenCalledTimes(1);
  });
  it.each<[string, () => HostLaunchWorkspaceAccess[]]>([["its own repository", bound], ["another repository", () => [{ ...isolated("at-one"), access_mode: "read" }]]])("says why a fork of %s cannot be prepared when its Location is what it was", async (_, attachments) => {
    failing();
    expect(await launch(attachments(), undefined, review(shown))).toMatchObject({ done: { exit_code: 1, error: expect.stringMatching(/^workspace_checkout_forbidden_path: /) }, ran: false });
  });
  it("is stopped, and not refused, when an attachment fails and its Location is unregistered at once", async () => {
    failing(async () => { stop(); await forgetWorkspace("at-work"); });
    expect(await launch(bound(), undefined, review(shown))).toMatchObject({ done: { error: "This run was stopped before it started." }, ran: false });
  });
  it("does not start when a directory attached is led out of its worktree right before it would", async () => {
    whilePreparing(async () => { await rm(join(root, "app"), { recursive: true }); await symlink(at("spare"), join(root, "app")); });
    expect(await launch(bound(), undefined, review(shown))).toMatchObject(UNAVAILABLE);
  });
  const TIMES = Object.keys(LATE) as Late[];
  it.each(TIMES.flatMap((when) => [
    ...[...DISOWNED, ...UNUSABLE].map(([what, change]) => [what, when, () => change(root, "work")] as const),
    ...NO_DIRECTORY.map(([what, change]) => [`a directory attached of it ${what}`, when, () => change(join(root, "app"))] as const),
  ]))("does not start when %s %s, and has the fork bound to it reported", async (_, when, change) => {
    const attachments = bound();
    LATE[when](change);
    const { done, ran } = await launch(attachments, undefined, review(shown));
    expect({ done, ran }).toMatchObject(UNAVAILABLE);
    expect(done.execution_workspace_reports).toMatchObject([reportOf([attachments[0]!])]);
  });
  it.each(TIMES)("starts, and has it reported, when only the fork bound to it is no worktree any more %s", async (when) => {
    const attachments = bound();
    LATE[when](() => rm(join(forkOf(attachments), ".git")));
    const { done, paths } = await launch(attachments, undefined, review(shown));
    expect({ done, paths }).toMatchObject({ done: { exit_code: 0, error: null }, paths: [root, join(root, "app")] });
    expect(done.execution_workspace_reports).toMatchObject([reportOf([attachments[0]!])]);
  });
  it("starts when only what is no concern of Git's changes in the version under review once Git has answered for the last time", async () => {
    LATE["once Git has answered for the last time"](() => changeProject(root));
    expect(await launch(bound(), undefined, review(shown))).toMatchObject({ done: { exit_code: 0, error: null }, paths: [root, join(root, "app")] });
  });
  it("is refused as that, and not for the fork of another repository attached before, when both are no worktrees any more", async () => {
    const other = { ...isolated("at-one"), access_mode: "read" as const }, fork = join(sandbox, "host", "task-worktrees", "at-one", `workspace:${other.execution_workspace.id}:1`);
    LATE["once Git has answered for the last time"](async () => { for (const each of [fork, root]) await rm(join(each, ".git")); });
    expect(await launch([other, ...bound()], undefined, review(shown))).toMatchObject(UNAVAILABLE);
  });
  it("is stopped, and not refused, when both come at once", async () => {
    whilePreparing(async () => { stop(); await forgetWorkspace("at-work"); });
    expect(await launch(bound(), undefined, review(shown))).toMatchObject({ done: { error: "This run was stopped before it started." }, ran: false });
  });

  it("is given another repository in the fork made for that", async () => {
    const other = { ...isolated("at-one"), access_mode: "read" as const };
    const fork = join(sandbox, "host", "task-worktrees", "at-one", `workspace:${other.execution_workspace.id}:1`);
    expect(await launch([other, ...bound()], undefined, review({ ...input(named("at-one"), "where"), ...shown }))).toMatchObject({ done: { exit_code: 0, error: null }, read: "a worktree", paths: [fork, root, join(root, "app")] });
    expect(worktrees()).toEqual([2, 1, 0, 0]);
  });
  it("is given another Location's fork as that, even one of the repository under review", async () => {
    await lead("at-two", "work");
    const other = { ...isolated("at-two"), access_mode: "read" as const };
    expect(await launch([other], undefined, review(shown))).toMatchObject({ done: { exit_code: 0, error: null }, paths: [join(sandbox, "host", "task-worktrees", "at-two", `workspace:${other.execution_workspace.id}:1`)] });
  });

  /** A coordinator woken while its Agents work: it looks into the same worktree as it is, and waits for none of them. */
  describe("that observes instead", () => {
    const observing = (uses: Partial<LaunchFrame> = {}, cwd_subpath?: string): Partial<LaunchFrame> => ({
      workspace_location_id: "at-work", ...uses, isolation: { ...READ_ONLY.isolation!, observe: true },
      workspace: { kind: "location", workspace_location_id: "at-work", execution_workspace: { id, generation: 1, base_commit: commit, ...(cwd_subpath ? { cwd_subpath } : {}) } },
    });
    beforeEach(() => writeFile(join(root, "where"), "still being written"));
    it("finds its input in the worktree, and Git works there, also from a subdirectory", async () => {
      for (const subpath of [undefined, "app"]) {
        // Whoever writes there holds it until all this Run would wait for is behind it.
        whilePreparing(hold(lease));
        expect(await launch([], undefined, observing({ ...input(named("at-work"), subpath ? "a.txt" : "where"), ...shown }, subpath), null))
          .toMatchObject({ done: { exit_code: 0, error: null }, cwd: subpath ? join(root, subpath) : root, read: subpath ? "reviewed\n" : "still being written", where: [root, "M where", reviewed].join() });
      }
      expect(delivered).toEqual([]);
    });
    // Before it looks there is no earlier entry to compare with: one that is whole is the worktree's.
    it.each(DISOWNED.filter(([what]) => what !== "it has another entry of its own"))("does not start when %s", async (_, change) => {
      await change(root, "work");
      expect(await launch([], undefined, observing(), null)).toMatchObject({ done: { exit_code: 1 }, ran: false });
    });
    it.each((Object.keys(LATE) as Late[]).flatMap((when) => DISOWNED.map(([what, change]) => [what, when, change] as const)))("does not start when %s %s", async (_, when, change) => {
      LATE[when](() => change(root, "work"));
      expect(await launch([], undefined, observing(), null)).toMatchObject({ done: { exit_code: 1 }, ran: false });
    });
    it("holds the repository it is given, and works, also from a subdirectory that is a repository of its own by now", async () => {
      git(join(root, "app"), "init", "-q");
      const head = save(join(root, "app"), "its own");
      let gated: boolean[] = [];
      whilePreparing(() => { gated = [free(["work"], []), free(["spare"], [])]; });
      expect(await launch([], undefined, observing(shown, "app"), null)).toMatchObject({ done: { exit_code: 0, error: null }, where: [join(root, "app"), "", head].join() });
      expect(gated).toEqual([false, true]);
    });
    it("does not start when its Location leads to another repository", async () => {
      await lead("at-work", "spare");
      expect(await launch([], undefined, observing(), null)).toMatchObject({ done: { exit_code: 1 }, ran: false });
    });
  });
});
