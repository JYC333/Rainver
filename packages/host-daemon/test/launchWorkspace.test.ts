import { randomUUID } from "node:crypto";
import { existsSync, rmSync, symlinkSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REMOTE_CWD_PLACEHOLDER, type HostLaunchWorkspaceAccess } from "@rainver/protocol";
import * as config from "../src/config.js";
import { loadConfig, saveConfig } from "../src/config.js";
import type { LaunchFrame } from "../src/execution.js";
import * as locationLease from "../src/locationLease.js";
import { worktreeLeaseKey } from "../src/locationLease.js";
import * as locationPlace from "../src/locationPlace.js";
import { forgetWorkspace } from "../src/remoteWorkspaceOps.js";
import * as taskMerge from "../src/taskMerge.js";
import * as taskWorktree from "../src/taskWorktree.js";
import { checkLocationRepository, prepareTaskWorktree, taskLeaseKey } from "../src/taskWorktree.js";
import { workspaceWorktreeKey } from "../src/worktreeIdentity.js";
import {
  at, atTheEnd, atTheLastLook, commit, delivered, DISOWNED, egress, entryOf, eventually, free, git, hold, input, INPUT, isolated, LATE, launch, lead, leadNowhere, leadUp, linkNotes, named, namespaced, NO_DIRECTORY, OF_THE_PROJECT, ordinary, READ_ONLY, READ_WRITE, sandbox, setUpLaunches, stop, UNUSABLE, UNUSABLE_TO_GIT, useIt, whilePreparing, worktrees,
  type Late, type Location, type Place,
} from "./support/launches.js";

/**
 * A Run works in the directory its own Location led to when the Host took its
 * leases, or in a worktree of the repository there, or it does not start.
 */
const CHANGED = "workspace_location_changed", ATTACHMENT_CHANGED = "workspace_attachment_repository_changed", REFUSED = { done: { exit_code: 1, error: expect.stringContaining(CHANGED) }, ran: false };
setUpLaunches();

/** Launches a Run in the Location itself. */
const inLocation = (location: Location, uses: Partial<LaunchFrame> = {}): Partial<LaunchFrame> => ({
  workspace_location_id: location, ...(location === "at-shared" ? { workspace: { kind: "location", ...named(location) } } : {}), ...uses,
});
/** A commit of all that is in the directory, which becomes a repository if it is none. */
function commitAll(place: Place): void {
  git(at(place), "init", "-q", "-b", "main");
  git(at(place), "add", ".");
  git(at(place), "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "-m", "first");
}

describe("a Run in its Location", () => {
  it.each<[string, Location, () => unknown, Partial<LaunchFrame>]>([
    ["it leads to another repository", "at-work", () => lead("at-work", "spare"), {}],
    ["it leads to a repository held for an attachment", "at-work", () => lead("at-work", "one"), { workspace_access: [ordinary("at-one")] }],
    ["one in the shared root leads to another repository", "at-shared", () => lead("at-shared", "spare"), {}],
    ["one in no repository leads to another such directory", "at-notes", () => lead("at-notes", "papers"), {}],
    ["it is unregistered", "at-work", () => forgetWorkspace("at-work"), {}],
    ["one of a read-only Run leads to another repository", "at-work", () => lead("at-work", "spare"), READ_ONLY],
  ])("does not start when %s while it waits", async (_, location, change, uses) => {
    await namespaced();
    expect(await launch([], change, inLocation(location, uses))).toMatchObject(REFUSED);
  });

  it.each<[string, Location, () => unknown, Partial<LaunchFrame>]>([
    ["it leads to another repository", "at-work", () => lead("at-work", "spare"), {}],
    ["one in the shared root leads to another repository", "at-shared", () => lead("at-shared", "spare"), {}],
    ["one in no repository becomes one", "at-notes", () => git(at("notes"), "init", "-q"), {}],
    ["it is unregistered", "at-work", () => forgetWorkspace("at-work"), {}],
    ["one of a read-only Run leads to another repository", "at-work", () => lead("at-work", "spare"), READ_ONLY],
  ])("does not start when %s right before it would", async (_, location, change, uses) => {
    await namespaced();
    let granted: number | undefined;
    atTheEnd(async () => { granted = egress.size; await change(); });
    expect(await launch([], undefined, inLocation(location, uses))).toMatchObject({ ...REFUSED, logs: expect.stringContaining(CHANGED) });
    expect(granted).toBe(uses.isolation ? 1 : 0);
  });

  it("says that it was stopped, not that it changed, when both happen while it is looked at with its leases held", async () => {
    const { lookAgain } = locationPlace;
    const change = async () => {
      vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce(async (places) => { await lead("at-work", "spare"); return lookAgain(places).finally(stop); });
    };
    expect(await launch([], change)).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started." }, ran: false });
  });

  it("starts when it is where it was, by whatever link", async () => {
    expect(await launch([], () => lead("at-work", "work", "another-link"))).toMatchObject({ done: { exit_code: 0 }, cwd: join(sandbox, "at-work"), where: "work" });
  });

  it.each<[Location, string, Partial<LaunchFrame>]>([
    ["at-work", "a native Run", {}], ["at-shared", "a native Run", {}], ["at-work", "a read-only namespace", READ_ONLY], ["at-shared", "a read-only namespace", READ_ONLY],
  ])("is given what was admitted, and its input can be read, when %s leads elsewhere while %s is prepared", async (location, _, uses) => {
    const mounted = await namespaced(), home = location === "at-shared" ? at("one") : at("work"), path = location === "at-shared" ? home : join(sandbox, location);
    git(at("spare"), "checkout", "-q", "-b", "elsewhere");
    whilePreparing(() => lead(location, "spare"));
    atTheEnd(() => lead(location, location === "at-shared" ? "one" : "work"));
    const result = await launch([], undefined, inLocation(location, { ...uses, ...input(named(location), "app/alias") }));
    const place = location === "at-shared" ? "one" : "work";
    // In a namespace nothing but the mounts is there to be opened; a native Run is given the file's own path, as ever.
    expect(result).toMatchObject({
      done: { exit_code: 0, error: null }, cwd: path, where: place, read: `input of ${place}`,
      input: { uri: pathToFileURL(join(uses.isolation ? path : home, "app", INPUT)).href },
    });
    if (uses.isolation) expect(await mounted()).toContainEqual([path, home]);
    expect(delivered).toMatchObject([{ git_before: { branch: "main", head: commit }, git_after: { branch: "main", head: commit } }]);
    // What a read-only Run compares is itself read in a namespace, a real one.
    if (!uses.isolation || process.env.PERSONAL_READONLY_OS === "1") expect(delivered[0]!.diff).toBe("");
  });

  it.each<["at-work" | "at-shared", string, Partial<LaunchFrame>]>([
    ["at-work", "native", {}], ["at-work", "read-only", READ_ONLY], ["at-shared", "native", {}], ["at-shared", "read-only", READ_ONLY],
  ])("works where the system finds %s, not where its links lead as text, in a %s Run", async (location, _, isolation) => {
    await namespaced();
    const directory = await leadUp(location);
    // An input behind another such link, within the workspace.
    await symlink(join(directory, "app"), join(directory, "sub"));
    await symlink("sub/../where", join(directory, "again"));
    expect(await launch([], undefined, inLocation(location, { ...isolation, ...input(named(location), "again") }))).toMatchObject({ done: { exit_code: 0, error: null }, where: "deep", read: "deep" });
  });

  it("does not start when it leads nowhere, whatever its links lead to as text, which keeps no other Run from starting", async () => {
    await leadNowhere("at-work");
    expect(await launch([])).toMatchObject({ done: { exit_code: 1 }, ran: false });
    expect(await launch([], undefined, inLocation("at-one"))).toMatchObject({ done: { exit_code: 0 }, where: "one" });
  });

  it("delivers what it changed there, wherever its Location leads by then", async () => {
    const script = `const fs = require("node:fs"); fs.writeFileSync("made", "made"); fs.unlinkSync(process.argv[1]); fs.symlinkSync(process.argv[2], process.argv[1]); console.log("{}")`;
    expect(await launch([], undefined, { argv: [process.execPath, "-e", script, REMOTE_CWD_PLACEHOLDER, at("spare")] })).toMatchObject({ done: { exit_code: 0 } });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.diff!.match(/^diff --git .*$/gm)).toEqual(["diff --git a/made b/made"]);
  });

  // The built-in Host's namespace, which only a machine that allows one can show.
  it.runIf(process.env.PERSONAL_READONLY_OS === "1")("is mounted at the path it is told in a writable namespace too", async () => {
    await saveConfig({ ...(await loadConfig())!, trust: "strict" });
    const script = `printf made > made; read -r prompt; uri=\${prompt#*file://}; uri=\${uri%%\\"*}; printf '{"cwd":"%s","read":"%s"}' "$(pwd)" "$(cat "$(printf %b "\${uri//%/\\\\x}")")"`;
    const uses: Partial<LaunchFrame> = { ...input(named("at-work"), "where"), isolation: { sandbox_mode: "read_write", egress_profile: "default" } };
    expect(await launch([], undefined, { ...uses, argv: ["/bin/bash", "-c", script] })).toMatchObject({ done: { exit_code: 0, error: null }, cwd: join(sandbox, "at-work"), read: "work" });
    expect(await readFile(join(at("work"), "made"), "utf8")).toBe("made");
  });

  it.each<[string, Partial<LaunchFrame>]>([["native", {}], ["read-only", READ_ONLY]])("starts nothing of a %s Run with an input that a link leads out of it", async (_, uses) => {
    await namespaced();
    expect(await launch([], undefined, { ...uses, ...input(named("at-work"), "out/where") })).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("escapes") }, ran: false });
  });

  it("holds the repository that the Run it waited for made of it", async () => {
    let held = false;
    atTheEnd(async () => { held = !free(["notes"], []); });
    expect(await launch([], () => commitAll("notes"), inLocation("at-notes"))).toMatchObject({ done: { exit_code: 0 }, where: "notes" });
    expect(held).toBe(true);
    expect(free(["notes"], [])).toBe(true);
  });
});

/** The Run waited for makes a repository of `notes`, where this one works: it decides anew what to hold, and nothing else. */
describe("a launch that is decided again", () => {
  /** `change` happens each time a launch has let go of its leases, before anything else of it. */
  function onRelease(change: () => void): () => number {
    const { releaseLocationLeases } = locationLease;
    let times = 0;
    vi.spyOn(locationLease, "releaseLocationLeases").mockImplementation((ids, holder) => {
      releaseLocationLeases(ids, holder);
      if (ids.length > 0 && holder.startsWith("launch-")) { times += 1; change(); }
    });
    return () => times;
  }
  const leadNow = (location: Location, place: Place) => { rmSync(join(sandbox, location)); symlinkSync(at(place), join(sandbox, location)); };

  it.each<[string, () => HostLaunchWorkspaceAccess, Location]>([
    ["an ordinary attachment", () => ordinary("at-one"), "at-one"],
    ["an ordinary attachment in the shared root", () => ordinary("at-shared"), "at-shared"],
    ["an ordinary attachment in no repository", () => ordinary("at-two"), "at-two"],
    ["an isolated attachment", () => isolated("at-one"), "at-one"],
  ])("does not take what %s leads to by then for what was admitted", async (name, attachment, location) => {
    if (name.endsWith("no repository")) await lead(location, "papers");
    expect(await launch([attachment()], async () => { commitAll("notes"); await lead(location, "spare"); }, inLocation("at-notes")))
      .toMatchObject({ done: { exit_code: 1, error: expect.stringContaining(ATTACHMENT_CHANGED) }, ran: false });
    expect(worktrees()).toEqual([0, 0, 0, 0]);
  });

  it("does not take what its Location leads to once its leases are let go of for what was admitted", async () => {
    onRelease(() => leadNow("at-notes", "spare"));
    expect(await launch([], () => commitAll("notes"), inLocation("at-notes"))).toMatchObject(REFUSED);
  });

  it("starts with an attachment that became part of the same repository", async () => {
    await lead("at-two", "notes");
    expect(await launch([ordinary("at-two"), ordinary("at-one")], () => commitAll("notes"), inLocation("at-notes")))
      .toMatchObject({ done: { exit_code: 0 }, cwd: join(sandbox, "at-notes"), paths: [join(sandbox, "at-two"), join(sandbox, "at-one")], where: "notes" });
  });

  it("lets who waited behind it go first", async () => {
    const say = (name: string): Partial<LaunchFrame> => inLocation("at-notes", { argv: [process.execPath, "-e", `require("node:fs").appendFileSync(process.argv[1], ${JSON.stringify(`${name} `)}); console.log("{}")`, join(sandbox, "order")] });
    const queued = vi.spyOn(locationLease, "acquireLocationLeases");
    let behind: Promise<unknown> | undefined;
    const first = await launch([], async () => {
      commitAll("notes");
      behind = launch([], undefined, say("behind"));
      await eventually(() => expect(queued).toHaveBeenCalledTimes(2));
    }, say("first"));
    expect(first).toMatchObject({ done: { exit_code: 0 } });
    expect(await behind).toMatchObject({ done: { exit_code: 0 } });
    expect(await readFile(join(sandbox, "order"), "utf8")).toBe("behind first ");
  });

  it("can be stopped while it waits again", async () => {
    let letGo = () => {};
    onRelease(() => { letGo = hold("at-notes"); setTimeout(() => { stop(); letGo(); }, 200); });
    expect(await launch([], () => commitAll("notes"), inLocation("at-notes"))).toMatchObject({ done: { exit_code: 1, error: "This run was stopped while it waited for its workspace." }, ran: false });
  });

  it("does not go on for ever where it is never twice the same", async () => {
    const times = onRelease(() => { if (times() < 8) { if (existsSync(join(at("notes"), ".git"))) rmSync(join(at("notes"), ".git"), { recursive: true }); else git(at("notes"), "init", "-q"); } });
    expect(await launch([], () => git(at("notes"), "init", "-q"), inLocation("at-notes"))).toMatchObject(REFUSED);
    expect(times()).toBe(3);
  });
});

describe.each<[string, () => [HostLaunchWorkspaceAccess[], Partial<LaunchFrame>], string]>([
  ["in", () => [[], inLocation("at-notes")], CHANGED],
  ["with an ordinary attachment that is", () => [[ordinary("at-notes")], inLocation("at-one")], ATTACHMENT_CHANGED],
])("a Run %s a worktree a person registered", (_, uses, error) => {
  beforeEach(linkNotes);
  const TIMES = Object.keys(LATE) as Late[];
  it.each(UNUSABLE_TO_GIT.flatMap(([what, change]) => TIMES.map((when) => [what, when, change] as const)))("does not start when %s %s", async (_, when, change) => {
    LATE[when](() => change(at("notes")));
    expect(await launch(uses()[0], undefined, uses()[1])).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining(error) }, ran: false });
  });
  it.each(TIMES)("starts when that is only used %s", async (when) => {
    LATE[when](() => useIt(at("notes")));
    expect(await launch(uses()[0], undefined, uses()[1])).toMatchObject({ done: { exit_code: 0, error: null }, where: "a worktree" });
  });
  it.each(OF_THE_PROJECT)("starts when %s then", async (_, change) => {
    atTheLastLook(() => change(at("notes")));
    expect(await launch(uses()[0], undefined, uses()[1])).toMatchObject({ done: { exit_code: 0, error: null }, where: "a worktree" });
  });
});

describe("a Run in a repository without a checkout", () => {
  const notes = (name: string) => join(at("notes"), name);
  /** `notes` as one, of its own or with what it has in common in that of `work`, as an entry has. */
  const bare = async (common?: Place) => {
    await rm(at("notes"), { recursive: true });
    git(sandbox, "clone", "-q", "--bare", at("work"), at("notes"));
    await writeFile(notes("where"), "bare");
    if (common) await writeFile(notes("commondir"), `${join(at(common), ".git")}\n`);
  };
  it.each<[string, () => unknown, () => unknown]>([
    ["the directory becomes one", () => {}, () => git(at("notes"), "init", "-q", "--bare")],
    ["it has no HEAD any more", bare, () => rm(notes("HEAD"))],
    ["it has no objects any more", bare, () => rename(notes("objects"), notes("objects-away"))],
    ["it comes to have its objects in another", bare, () => writeFile(notes("commondir"), `${join(at("spare"), ".git")}\n`)],
    ["it has its objects in yet another", () => bare("work"), () => writeFile(notes("commondir"), `${join(at("spare"), ".git")}\n`)],
    ["Git cannot tell where it has its objects", () => bare("work"), () => writeFile(notes("commondir"), "absent/../objects\n")],
    ["another takes the place of the one it has its objects in", () => bare("work"), async () => {
      await rename(join(at("work"), ".git"), join(at("work"), "away"));
      await cp(join(at("spare"), ".git"), join(at("work"), ".git"), { recursive: true });
    }],
  ])("does not start when %s once Git has answered for the last time", async (_, before, change) => {
    await before();
    atTheLastLook(change);
    expect(await launch([], undefined, inLocation("at-notes"))).toMatchObject(REFUSED);
  });
  it("starts when that is only used then, and how it names where it has its objects is another", async () => {
    await bare("work");
    atTheLastLook(async () => {
      git(at("notes"), "update-ref", "refs/heads/more", commit);
      git(at("notes"), "symbolic-ref", "HEAD", "refs/heads/more");
      await writeFile(notes("commondir"), "../work/.git");
    });
    expect(await launch([], undefined, inLocation("at-notes"))).toMatchObject({ done: { exit_code: 0, error: null }, where: "bare" });
  });
});

describe("a Run in a worktree", () => {
  const id = randomUUID();
  /** The two kinds: a Task's own, and an execution workspace. Each with the lease it waits for. */
  const KINDS = ["Task worktree", "execution workspace"] as const;
  function own(kind: (typeof KINDS)[number], location: Location = "at-work") {
    const ref = isolated(location, id).execution_workspace, key = kind === "Task worktree" ? "task" : workspaceWorktreeKey(ref);
    return {
      root: join(sandbox, "host", "task-worktrees", location, key), lease: taskLeaseKey(location, key),
      uses: { workspace_location_id: location, workspace: { kind: "location", workspace_location_id: location, ...(kind === "Task worktree" ? { worktree: { task_id: key } } : { execution_workspace: ref }) } } satisfies Partial<LaunchFrame>,
    };
  }

  it.each(KINDS)("does not start, nor is one made, when the Location of its %s leads to another repository while it waits", async (kind) => {
    const { uses, lease } = own(kind);
    expect(await launch([], () => lead("at-work", "spare"), uses, lease)).toMatchObject(REFUSED);
    // Nor while a command still works in the worktree, which is waited for with the leases held.
    const done = hold(worktreeLeaseKey(lease));
    await lead("at-work", "work");
    expect(await launch([], async () => { await lead("at-work", "one"); done(); }, uses, null)).toMatchObject(REFUSED);
    expect(worktrees()).toEqual([0, 0, 0, 0]);
  });

  it.each(KINDS)("works in its %s of the repository admitted, and reads its input there, when the Location leads elsewhere later", async (kind) => {
    const { uses, root } = own(kind), { prepareTaskWorktree } = taskWorktree;
    vi.spyOn(taskWorktree, "prepareTaskWorktree").mockImplementationOnce(async (...args) => { await lead("at-work", "spare"); return prepareTaskWorktree(...args); });
    expect(await launch([], undefined, { ...uses, ...input(named("at-work"), "where") }))
      .toMatchObject({ done: { exit_code: 0 }, cwd: root, where: "a worktree", read: "a worktree", input: { uri: pathToFileURL(join(root, "where")).href } });
    expect(worktrees()).toEqual([1, 0, 0, 0]);
  });

  it.each<[string, Partial<LaunchFrame>]>([["native", {}], ["read-only", READ_ONLY]])("reads an input by its root or its subdirectory in a %s Run", async (_, isolation) => {
    await namespaced();
    const { uses: { workspace }, root } = own("execution workspace");
    const scoped = { ...isolation, workspace_location_id: "at-one", workspace: { ...workspace, execution_workspace: { ...isolated("at-work", id).execution_workspace, cwd_subpath: "app" } } } as const;
    // `at-one` is what the subdirectory is known by: its own Location, not the one the worktree is of.
    const report = `process.stdout.write(JSON.stringify({ cwd: process.argv[1], read: require("node:fs").readFileSync(require("node:url").fileURLToPath(JSON.parse(require("node:fs").readFileSync(0, "utf8")).uri), "utf8") }))`;
    const argv = [process.execPath, "-e", `/* RAINVER_WORKSPACE_ACCESS */ ${report}`, REMOTE_CWD_PLACEHOLDER];
    expect(await launch([], undefined, { ...scoped, ...input(named("at-work"), "where"), argv }, "at-work")).toMatchObject({ done: { exit_code: 0, error: null }, cwd: join(root, "app"), read: "a worktree" });
    expect(await launch([], undefined, { ...scoped, ...input(named("at-one"), "a.txt"), argv }, "at-work")).toMatchObject({ done: { exit_code: 0, error: null }, cwd: join(root, "app"), read: "a\n" });
    // The tree of a read-only one is read in a namespace, a real one, which needs the top of the worktree.
    if (!("isolation" in isolation) || process.env.PERSONAL_READONLY_OS === "1") expect(delivered.map(({ diff }) => diff)).toEqual(["", ""]);
  });

  it.each(KINDS)("does not start when its %s is made another repository's right before it would", async (kind) => {
    const { uses, root } = own(kind);
    whilePreparing(async () => {
      git(at("spare"), "worktree", "add", "-q", "--detach", join(sandbox, "its"));
      await writeFile(join(root, ".git"), await readFile(join(sandbox, "its", ".git")));
    });
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 1, error: "execution_workspace_git_entry_unverified" }, ran: false });
  });

  const TIMES = Object.keys(LATE) as Late[];
  it.each(KINDS.flatMap((kind) => [...DISOWNED, ...UNUSABLE].flatMap(([what, change]) => TIMES.map((when) => [kind, what, when, change] as const))))("does not start in its %s when %s %s", async (kind, _, when, change) => {
    const { uses, root } = own(kind);
    LATE[when](() => change(root, "work"));
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 1, error: "execution_workspace_git_entry_unverified" }, ran: false });
  });
  it.each(KINDS.flatMap((kind) => TIMES.map((when) => [kind, when] as const)))("starts in its %s when that is only used %s", async (kind, when) => {
    const { uses, root } = own(kind);
    LATE[when](() => useIt(root));
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 0, error: null }, cwd: root, where: "a worktree" });
  });
  it.each(OF_THE_PROJECT)("starts when %s once Git has answered for the last time", async (_, change) => {
    const { uses, root } = own("execution workspace");
    atTheLastLook(() => change(root));
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 0, error: null }, cwd: root, where: "a worktree" });
  });
  it("says that it was stopped when its entry does not say any more which repository it is of then as well", async () => {
    const { uses, root } = own("execution workspace");
    atTheLastLook(async () => { await rm(join(await entryOf(root), "commondir")); stop(); });
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started." }, ran: false });
  });
  it.each(NO_DIRECTORY.flatMap(([what, change]) => TIMES.map((when) => [what, when, change] as const)))("does not start when its subdirectory %s %s", async (_, when, change) => {
    const { uses, root } = own("execution workspace"), execution_workspace = { ...isolated("at-work", id).execution_workspace, cwd_subpath: "app" };
    LATE[when](() => change(join(root, "app")));
    expect(await launch([], undefined, { workspace: { ...uses.workspace, execution_workspace } as never })).toMatchObject(REFUSED);
  });
  it.each<[string, Partial<LaunchFrame>]>([["read-only", READ_ONLY], ["strict", READ_WRITE]])("closes the way out of a %s one whose worktree is not its own any more", async (mode, isolation) => {
    await namespaced();
    if (mode === "strict") await saveConfig({ ...(await loadConfig())!, trust: "strict" });
    const { uses, root } = own("execution workspace");
    let granted: number | undefined;
    atTheLastLook(async () => { granted = egress.size; await rm(join(await entryOf(root), "commondir")); });
    expect(await launch([], undefined, { ...uses, ...isolation })).toMatchObject({ done: { exit_code: 1, error: "execution_workspace_git_entry_unverified" }, ran: false });
    expect(granted).toBe(1);
  });
  it("resolves a merge in the worktree that has it, while that is its own", async () => {
    const { root, uses } = own("Task worktree"), check = await checkLocationRepository(at("work"));
    if (check.kind !== "repository") throw new Error("fixture");
    await prepareTaskWorktree(check.repo, "at-work", "task", "earlier");
    vi.spyOn(taskMerge, "mergeResolutionWorktree").mockResolvedValue({ root, gitCommonDir: check.repo.gitCommonDir });
    const merging = { ...uses, workspace: { ...uses.workspace, worktree: { task_id: "task", merge_id: "merge" } } } as Partial<LaunchFrame>;
    expect(await launch([], undefined, merging)).toMatchObject({ done: { exit_code: 0 }, cwd: root, where: "a worktree" });
    atTheLastLook(() => rm(join(root, ".git")));
    expect(await launch([], undefined, merging)).toMatchObject({ done: { exit_code: 1, error: "execution_workspace_git_entry_unverified" }, ran: false });
  });

  it("does not start when its subdirectory is a file", async () => {
    const execution_workspace = { ...isolated("at-work", id).execution_workspace, cwd_subpath: "where" };
    expect(await launch([], undefined, { workspace: { ...own("execution workspace").uses.workspace, execution_workspace } as never })).toMatchObject({ done: { error: "workspace_scope_not_a_directory" }, ran: false });
  });

  it("is given one when the Run it waited for made the first commit, and works in place until there is one", async () => {
    const { uses, root } = own("Task worktree", "at-notes");
    expect(await launch([], () => lead("at-notes", "notes", "another-link"), uses)).toMatchObject({ done: { exit_code: 0 }, cwd: join(sandbox, "at-notes"), where: "notes" });
    expect(existsSync(root)).toBe(false);
    git(at("notes"), "init", "-q", "-b", "main");
    expect(await launch([], () => commitAll("notes"), uses)).toMatchObject({ done: { exit_code: 0 }, cwd: root, where: "notes" });
    expect(free(["notes"], [])).toBe(true);
  });

  it.each([["", CHANGED], [", and says so when it was stopped as well", "This run was stopped before it started."]])("does not start in a checkout that got its first commit right before it would%s", async (_, error) => {
    git(at("notes"), "init", "-q", "-b", "main");
    atTheEnd(() => { commitAll("notes"); if (error !== CHANGED) stop(); });
    expect(await launch([], undefined, own("Task worktree", "at-notes").uses)).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining(error) }, ran: false });
  });

  /** `change` happens in the look at its workspace before anything is prepared, once Git has answered: what is registered is read after that. */
  function onceGitAnswered(change: () => unknown): void {
    const { lookAgain } = locationPlace;
    vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce((places) => {
      vi.spyOn(config, "loadConfig").mockImplementationOnce(async () => { await change(); return loadConfig(); });
      return lookAgain(places);
    });
  }
  const inNotes = (...args: string[]) => git(at("notes"), ...args);
  const first = () => inNotes("-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "first");
  /** The ways to a first commit that HEAD names, each with what is there before. */
  const FIRST: Array<[string, () => unknown, () => unknown]> = [
    ["on its branch", () => {}, first],
    ["on another branch", () => {}, () => { inNotes("checkout", "-q", "-b", "topic/other"); first(); }],
    ["on a branch that is packed", () => {}, () => { first(); inNotes("pack-refs", "--all"); }],
    ["on a branch that its own is a name of", () => inNotes("symbolic-ref", "refs/heads/main", "refs/heads/other"), first],
    ["by going to a branch that has one", () => inNotes("fetch", "-q", at("spare"), "main:ready"), () => inNotes("symbolic-ref", "HEAD", "refs/heads/ready")],
    ["by going to a commit", () => inNotes("fetch", "-q", at("spare"), "main:ready"), () => inNotes("update-ref", "--no-deref", "HEAD", commit)],
  ];
  it.each(FIRST)("does not start in a checkout that got its first commit %s once Git has answered for the last time", async (_, before, change) => {
    inNotes("init", "-q", "-b", "main");
    await before();
    expect(await checkLocationRepository(at("notes"))).toEqual({ kind: "no_commit" });
    atTheLastLook(change);
    expect(await launch([], undefined, own("Task worktree", "at-notes").uses)).toMatchObject(REFUSED);
    expect(await checkLocationRepository(at("notes"))).toMatchObject({ kind: "repository" });
    expect(free(["notes"], [])).toBe(true);
  });
  // Git passes over an empty `.git`. But it may be a repository being made, and a Task is not to work in a checkout that could have given it a worktree.
  it.each<[string, Partial<LaunchFrame>, object]>([
    ["does not start for a Task", own("Task worktree", "at-notes").uses, REFUSED], ["starts for no Task", inLocation("at-notes"), { done: { exit_code: 0 }, where: "notes" }],
  ])("%s in a directory that gets an empty .git then", async (_, uses, result) => {
    atTheLastLook(() => mkdir(join(at("notes"), ".git")));
    expect(await launch([], undefined, uses)).toMatchObject(result);
  });
  it("says that it was stopped when that happens then as well", async () => {
    inNotes("init", "-q", "-b", "main");
    atTheLastLook(() => { first(); stop(); });
    expect(await launch([], undefined, own("Task worktree", "at-notes").uses)).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started." }, ran: false });
  });
  it("is given one when the first commit is made once Git has answered, but nothing is prepared yet", async () => {
    const { uses, root } = own("Task worktree", "at-notes");
    inNotes("init", "-q", "-b", "main");
    onceGitAnswered(() => commitAll("notes"));
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 0 }, cwd: root, where: "notes" });
  });
  it.each<[string, () => unknown, Partial<LaunchFrame>]>([
    ["a checkout without a commit in which something is staged and configured", () => { inNotes("init", "-q", "-b", "main"); return () => { inNotes("add", "."); inNotes("config", "user.name", "Person"); }; }, own("Task worktree", "at-notes").uses],
    ["a checkout that gets one more commit", () => { commitAll("notes"); return first; }, inLocation("at-notes")],
    ["a checkout without a commit that gets one, when it is no Task's", () => { inNotes("init", "-q", "-b", "main"); return first; }, inLocation("at-notes")],
  ])("starts in %s then", async (_, before, uses) => {
    atTheLastLook(before() as () => unknown);
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 0 }, cwd: join(sandbox, "at-notes"), where: "notes" });
  });

  // The built-in Host gives a Task a namespace, whose way out is open by then.
  it("closes the way out of a namespaced one that is not started for its first commit", async () => {
    await namespaced();
    await saveConfig({ ...(await loadConfig())!, trust: "strict" });
    git(at("notes"), "init", "-q", "-b", "main");
    let granted: number | undefined;
    atTheEnd(() => { granted = egress.size; commitAll("notes"); });
    const uses = { ...own("Task worktree", "at-notes").uses, isolation: { sandbox_mode: "read_write", egress_profile: "default" } } as const;
    expect(await launch([], undefined, uses)).toMatchObject(REFUSED);
    expect(granted).toBe(1);
  });

  it("never works in the checkout because git could not tell what is there", async () => {
    const { uses } = own("Task worktree");
    // The branch is there, but its commit cannot be read.
    for (const entry of await readdir(join(at("work"), ".git", "objects"))) await rm(join(at("work"), ".git", "objects", entry), { recursive: true });
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 1, error: expect.stringContaining("cannot make a Task worktree") }, ran: false });
    await rm(join(sandbox, "at-work"));
    await symlink("at-work", join(sandbox, "at-work"));
    expect(await checkLocationRepository(join(sandbox, "at-work"))).toMatchObject({ kind: "unusable" });
  });
});
