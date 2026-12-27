import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runHostCommand } from "../src/commandRun.js";
import * as config from "../src/config.js";
import { loadConfig, saveConfig, type HostTrustMode } from "../src/config.js";
import { prepareExecutionWorkspace } from "../src/executionWorkspace.js";
import * as locationLease from "../src/locationLease.js";
import { hasLeaseWaiters, tryGateLocations, worktreeLeaseKey } from "../src/locationLease.js";
import * as locationPlace from "../src/locationPlace.js";
import { forgetWorkspace } from "../src/remoteWorkspaceOps.js";
import * as repositoryGate from "../src/repositoryGate.js";
import * as strictNamespace from "../src/strictNamespace.js";
import * as taskWorktree from "../src/taskWorktree.js";
import { checkLocationRepository, prepareTaskWorktree, taskLeaseKey, withTaskHeld } from "../src/taskWorktree.js";
import * as workspaceAttachments from "../src/workspaceAttachments.js";
import * as workspaceLaunchIdentity from "../src/workspaceLaunchIdentity.js";
import { workspaceWorktreeKey } from "../src/worktreeIdentity.js";
import { at, begin, changeProject, commit, eventually, free, git, hold, isolated, launch, lead, leadNowhere, leadUp, linkNotes, LOCATIONS, named, namespaced, OF_THE_PROJECT, onQueued, REPOSITORIES, sandbox, setUpLaunches, stop, stopAtWait, STOPS, UNUSABLE, UNUSABLE_TO_GIT, useIt, type Location, type Place } from "./support/launches.js";

/** A strict Host always enters `/usr/bin/bwrap`. Here it follows the override a paired one has, as in commandRun.test.ts. */
vi.mock("../src/strictNamespace.js", async (original) => {
  const actual = await original<typeof import("../src/strictNamespace.js")>();
  return { ...actual, buildStrictNamespaceCommand: (...input: Parameters<typeof actual.buildStrictNamespaceCommand>) =>
    ({ ...actual.buildStrictNamespaceCommand(...input), command: process.env.RAINVER_HOST_BWRAP! }) };
});

/**
 * A command runs in the directory its Location led to when the Host took what
 * it holds for it, or in a worktree of the repository there, or not at all.
 */
const CHANGED = "workspace_location_changed", NO_DIRECTORY = "workspace_scope_not_a_directory", UNRECOGNISED = "the Task worktree is there but is not a git worktree Rainver recognises";
setUpLaunches();
beforeEach(async () => {
  await namespaced();
  // What a report of the entries tells apart.
  for (const place of [...REPOSITORIES, "notes", "papers"] as const) await writeFile(join(at(place), `in-${place}`), "");
});

type Request = Parameters<typeof runHostCommand>[0];
const MODES: Record<string, [HostTrustMode, Partial<Request>]> = {
  "natively": ["trusted", {}],
  "in a read-only namespace": ["trusted", { isolation: { sandbox_mode: "read_only", egress_profile: "none" } }],
  "on a strict Host": ["strict", {}],
};
const REAL = process.env.PERSONAL_READONLY_OS === "1";
/** The ways a frame names a Location in which nothing is prepared. */
const inPlace = (location: Location): Partial<Request> => ({ workspace: { kind: "location", ...named(location) } });
const byId = (location: Location): Partial<Request> => ({ workspace_location_id: location });
const ofTask = (location: Location): Partial<Request> => ({ workspace: { kind: "location", ...named(location), worktree: { task_id: "task" } } });
const ofWorkspace = (location: Location, id: string, cwd_subpath?: string): Partial<Request> => ({ workspace: { kind: "location", ...named(location), execution_workspace: { id, generation: 1, ...(cwd_subpath ? { cwd_subpath } : {}) } } });

/** Runs a command that says where it is; `ran` tells whether it was started, wherever that was. */
async function command(uses: Partial<Request>, mode: keyof typeof MODES = "natively", script = "cat where") {
  const [trust, isolation] = MODES[mode]!;
  await saveConfig({ ...(await loadConfig())!, trust });
  const { stdout, ...rest } = await begin("command", runHostCommand({ request_id: "command", timeout_seconds: 20, command: ["/bin/sh", "-c", `echo started; ${script}`], ...isolation, ...uses }));
  expect(free(), "nothing of the command is held").toBe(true);
  expect(await readdir(join(sandbox, "host", "commands")).catch(() => []), "nor left").toEqual([]);
  return { ...rest, ran: stdout.startsWith("started\n"), where: stdout.replace("started\n", "") };
}
const refused = (error: string) => ({ exit_code: 1, stderr: "", timed_out: false, error, ran: false, where: "" });
const ranIn = (where: string) => ({ exit_code: 0, stderr: "", timed_out: false, error: null, ran: true, where });

/** Keeps it by another name, and has a file by its own. */
const intoFile = async (directory: string) => { await rename(directory, `${directory}-away`); await writeFile(directory, ""); };

/** When something happens to a command that has already decided what to hold. */
const WHEN = {
  "right after it has what it holds": (change: () => unknown) => {
    const { holdRepositories } = repositoryGate;
    vi.spyOn(repositoryGate, "holdRepositories").mockImplementationOnce(async (...input) => {
      const held = await holdRepositories(...input);
      await change();
      return held;
    });
  },
  "while it is prepared": (change: () => unknown) => {
    const { existingWorkspaceAttachments } = workspaceAttachments;
    vi.spyOn(workspaceAttachments, "existingWorkspaceAttachments").mockImplementationOnce(async (...input) => {
      const found = await existingWorkspaceAttachments(...input);
      await change();
      return found;
    });
  },
  "right before it would start": (change: () => unknown) => {
    const { lookAgain } = locationPlace;
    vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce(async (places) => { await change(); return lookAgain(places); });
  },
  "once Git has answered for the last time": (change: () => unknown) => {
    const { lookAgain } = locationPlace, { loadConfig: load } = config;
    vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce((places) => {
      // What is registered is read after that, and is the last wait of all.
      vi.spyOn(config, "loadConfig").mockImplementationOnce(async () => { await change(); return load(); });
      return lookAgain(places);
    });
  },
};
type When = keyof typeof WHEN;
const EVERY = Object.keys(WHEN) as When[];
/** Too late for the look at the worktree itself to find it. */
const LATE = EVERY.slice(2);

describe("a command in its Location", () => {
  const spare = () => lead("at-work", "spare");
  const cases: Array<[string, () => Partial<Request> | Promise<Partial<Request>>, () => unknown, keyof typeof MODES]> = [
    ["it leads to another repository", () => inPlace("at-work"), spare, "natively"],
    ["it is named by its id alone and leads to another repository", () => byId("at-work"), spare, "natively"],
    ["it is asked about a Task without a worktree and leads to another repository", () => ofTask("at-work"), spare, "natively"],
    ["one in the shared root leads to another repository", () => inPlace("at-shared"), () => lead("at-shared", "spare"), "natively"],
    ["one in no repository leads to another such directory", () => inPlace("at-notes"), () => lead("at-notes", "papers"), "natively"],
    ["one in no repository becomes one", () => inPlace("at-notes"), () => git(at("notes"), "init", "-q"), "natively"],
    ["one in no repository comes to be in one", () => inPlace("at-notes"), () => git(sandbox, "init", "-q"), "natively"],
    ["it leads to a repository held for an attachment", async () => {
      const attached = isolated("at-one");
      await prepare("one", "at-one", attached.execution_workspace.id);
      return { ...inPlace("at-work"), workspace_access: [attached] };
    }, () => lead("at-work", "one"), "natively"],
    ["it is unregistered", () => inPlace("at-work"), () => forgetWorkspace("at-work"), "natively"],
    ["it is only to be read and leads to another repository", () => inPlace("at-work"), spare, "in a read-only namespace"],
    ["it leads to another repository, on a strict Host", () => byId("at-work"), spare, "on a strict Host"],
  ];
  it.each(cases.flatMap((each) => EVERY.map((when): [string, When, ...typeof each] => [each[0], when, ...each])))("does not start when %s %s", async (_, when, _case, uses, change, mode) => {
    const request = await uses();
    WHEN[when](change);
    expect(await command(request, mode)).toEqual(refused(CHANGED));
  });

  it.each(["at-work", "at-shared", "at-notes"] as const)("runs where %s led when it was let in, whatever that link does from its last look on", async (location) => {
    const place = { "at-work": "work", "at-shared": "one", "at-notes": "notes" }[location] as Place;
    const { lookAgain } = locationPlace;
    for (const mode of Object.keys(MODES)) {
      await lead(location, place);
      const after = vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce(async (places) => {
        const looks = await lookAgain(places);
        await lead(location, "spare");
        return looks;
      });
      const result = await command({ ...inPlace(location), report_entries: true }, mode);
      expect(after, mode).toHaveBeenCalledTimes(1);
      expect(result, mode).toEqual({ ...ranIn(place), entries: expect.arrayContaining([`in-${place}`]) });
      after.mockRestore();
    }
  });

  it.each(EVERY)("runs when something is committed there %s", async (when) => {
    WHEN[when](() => git(at("work"), "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "-a", "--allow-empty", "-m", "more"));
    expect(await command(ofTask("at-work"))).toEqual(ranIn("work"));
  });

  it.each(UNUSABLE_TO_GIT)("does not start in a worktree a person registered when %s once Git has answered for the last time", async (_, change) => {
    await linkNotes();
    WHEN["once Git has answered for the last time"](() => change(at("notes")));
    expect(await command(inPlace("at-notes"))).toEqual(refused(CHANGED));
  });
  it("runs in one that is only used then", async () => {
    await linkNotes();
    WHEN["once Git has answered for the last time"](() => useIt(at("notes")));
    expect(await command(inPlace("at-notes"))).toEqual(ranIn("a worktree"));
  });

  it("runs in one, and in no repository, when what is no concern of Git's changes there then", async () => {
    WHEN["once Git has answered for the last time"](async () => { for (const [, change] of OF_THE_PROJECT.slice(0, 4)) await change(at("notes")); });
    expect(await command(inPlace("at-notes"))).toEqual(ranIn("notes"));
    await linkNotes();
    WHEN["once Git has answered for the last time"](() => changeProject(at("notes")));
    expect(await command(inPlace("at-notes"))).toEqual(ranIn("a worktree"));
  });

  it.each(["at-work", "at-shared"] as const)("runs where the system finds %s, not where its links lead as text", async (location) => {
    const directory = await leadUp(location), held = vi.spyOn(repositoryGate, "holdRepositories");
    for (const mode of Object.keys(MODES)) {
      expect(await command({ ...inPlace(location), report_entries: true }, mode), mode).toEqual({ ...ranIn("deep"), entries: expect.arrayContaining(["in-deep"]) });
      expect(held.mock.lastCall, mode).toEqual([[join(directory, ".git")]]);
    }
    await prepare(directory, location);
    expect(await command(ofTask(location), "natively", "cat where; git rev-parse --path-format=absolute --git-common-dir")).toEqual(ranIn(`a worktree${join(directory, ".git")}\n`));
  });

  it("runs nowhere when it leads nowhere, whatever its links lead to as text", async () => {
    await leadNowhere("at-work");
    for (const uses of [inPlace, ofTask]) expect(await command(uses("at-work"))).toEqual(refused("The path registered for workspace at-work leads nowhere on this Host."));
    await rm(join(sandbox, "at-work"));
    await symlink("absent", join(sandbox, "at-work"));
    expect(await command(inPlace("at-work"))).toMatchObject({ exit_code: 1, error: expect.stringContaining("ENOENT"), ran: false });
  });

  it("runs when it leads where it did, by whatever link", async () => {
    WHEN["while it is prepared"](() => lead("at-work", "work", "another-link"));
    expect(await command(inPlace("at-work"))).toEqual(ranIn("work"));
  });

  it("reports the entries of the directory it ran in when it leads its own Location elsewhere", async () => {
    const link = join(sandbox, "at-work");
    const { entries, ...result } = await command({ ...byId("at-work"), report_entries: true }, "natively", `rm ${link}; ln -s ${at("spare")} ${link}; : > made; cat where`) as Awaited<ReturnType<typeof command>> & { entries: string[] };
    expect(result).toEqual(ranIn("work"));
    expect(entries).toEqual(expect.arrayContaining(["in-work", "made"]));
    expect([existsSync(join(at("work"), "made")), existsSync(join(at("spare"), "made"))]).toEqual([true, false]);
  });

  it.each(Object.keys(MODES))("is given it to write unless it is only to be read, %s", async (mode) => {
    const result = await command(inPlace("at-work"), mode, "(: > made) 2> /dev/null; cat where; git rev-parse --verify -q HEAD");
    expect(result).toEqual(ranIn(`work${commit}\n`));
    // Only a real namespace keeps anything from being written.
    if (mode !== "in a read-only namespace" || REAL) expect(existsSync(join(at("work"), "made"))).toBe(mode !== "in a read-only namespace");
  });

  it.each<[string, (location: Location) => Partial<Request>]>([["as its workspace", inPlace], ["by its id alone", byId], ["for a Task without a worktree", ofTask]])("waits for what its Location leads to once it is let in, named %s", async (_, uses) => {
    const open = tryGateLocations(["at-work"], [], "alignment")!;
    // Registered elsewhere while an alignment has the Location; then one of the repository that is there now is waited for.
    const release = hold(repositoryGate.repositoryLeaseKey(join(at("spare"), ".git"))), entering = vi.spyOn(locationLease, "enterLocations");
    const result = command(uses("at-work"));
    try {
      await eventually(() => expect(entering).toHaveBeenCalled());
      const config = (await loadConfig())!;
      await saveConfig({ ...config, workspaces: { ...config.workspaces, "at-work": at("spare") } });
    } finally { open(); }
    await eventually(() => expect(hasLeaseWaiters()).toBe(true));
    expect(tryGateLocations(["at-work"], [], "alignment")).toBeNull();
    // It keeps out an alignment of that repository, and of no other.
    expect(free(["work"], [])).toBe(true);
    release();
    expect(await result).toEqual(ranIn("spare"));
  });
});

/** Makes a worktree of the repository at `place`, or in that directory. Answers where it is. */
async function prepare(place: string, location: Location, workspace?: string): Promise<string> {
  const check = await checkLocationRepository(place.startsWith("/") ? place : at(place as Place));
  if (check.kind !== "repository") throw new Error("fixture");
  return (workspace ? await prepareExecutionWorkspace(check.repo, location, { id: workspace, generation: 1, base_commit: commit }, "run")
    : await prepareTaskWorktree(check.repo, location, "task", "run")).root;
}

describe.each<[string, boolean]>([["a Task's worktree", false], ["an execution workspace", true]])("a command in %s", (_, isolatedOne) => {
  const id = randomUUID(), UNAVAILABLE = isolatedOne ? "execution_workspace_repository_unavailable" : CHANGED;
  const uses = (subpath?: string) => isolatedOne ? ofWorkspace("at-work", id, subpath) : ofTask("at-work");
  let root: string;
  beforeEach(async () => { root = await prepare("work", "at-work", isolatedOne ? id : undefined); });
  /** It is not there any more, but what is in it is kept. */
  const away = () => rename(root, `${root}-away`);

  it.each(Object.keys(MODES))("runs there, %s, also when its Location leads elsewhere once it is about to start", async (mode) => {
    const { lookAgain } = locationPlace;
    vi.spyOn(locationPlace, "lookAgain").mockImplementationOnce(async (places) => {
      const looks = await lookAgain(places);
      await lead("at-work", "spare");
      return looks;
    });
    const result = await command({ ...uses(), report_entries: true }, mode, "cat where; pwd; git rev-parse HEAD");
    expect(result).toEqual({ ...ranIn(`a worktree${root}\n${commit}\n`), entries: expect.arrayContaining(["where", "app"]) });
  });

  // An isolated one says that it is missing if its Location is in no repository, and the later looks find that first.
  it.each<[string, When, () => unknown, string]>([
    ...EVERY.map((when): [string, When, () => unknown, string] => ["its Location leads to another repository", when, () => lead("at-work", "spare"), UNAVAILABLE]),
    ...EVERY.map((when): [string, When, () => unknown, string] => ["its Location leads to no repository", when, () => lead("at-work", "notes"),
      isolatedOne && !LATE.includes(when) ? "execution_workspace_missing" : UNAVAILABLE]),
    ...EVERY.map((when): [string, When, () => unknown, string] => ["its Location is unregistered", when, () => forgetWorkspace("at-work"),
      isolatedOne && !LATE.includes(when) ? "execution_workspace_missing" : UNAVAILABLE]),
    ["it is gone", "while it is prepared", away, isolatedOne ? "execution_workspace_missing" : CHANGED],
    ...LATE.map((when): [string, When, () => unknown, string] => ["it is gone", when, away, UNAVAILABLE]),
    ["it is a link to the checkout", "while it is prepared", async () => { await away(); await symlink(at("work"), root); }, UNRECOGNISED],
    ["it is a link to the checkout", "right before it would start", async () => { await away(); await symlink(at("work"), root); }, UNAVAILABLE],
    ["it is another repository's", "while it is prepared", () => { writeFileSync(join(root, ".git"), `gitdir: ${join(at("spare"), ".git")}\n`); }, UNRECOGNISED],
    ...LATE.map((when): [string, When, () => unknown, string] => ["it is another repository's", when, () => { writeFileSync(join(root, ".git"), `gitdir: ${join(at("spare"), ".git")}\n`); }, UNAVAILABLE]),
  ])("runs nowhere when %s %s", async (_, when, change, error) => {
    WHEN[when](change);
    expect(await command(uses())).toEqual(refused(error));
  });

  it.each(UNUSABLE.flatMap(([what, change]) => LATE.map((when) => [what, when, change] as const)))("runs nowhere when %s %s", async (_, when, change) => {
    WHEN[when](() => change(root));
    expect(await command(uses())).toEqual(refused(UNAVAILABLE));
  });
  it.each(LATE)("runs there when it is only used %s", async (when) => {
    WHEN[when](async () => { await useIt(root); await changeProject(root); });
    expect(await command(uses())).toEqual(ranIn("a worktree"));
  });

  it("runs nowhere, not in the checkout, when it is there and its Location led to no repository of it from the start", async () => {
    await lead("at-work", "notes");
    expect(await command(uses())).toEqual(refused(isolatedOne ? "execution_workspace_missing" : UNRECOGNISED));
    await lead("at-work", "spare");
    expect(await command(uses())).toEqual(refused(UNRECOGNISED));
  });

  it("runs nowhere when what is there cannot be a worktree of this Host", async () => {
    // Its directory is reached through a link, which this Host never makes.
    const base = join(sandbox, "host", "task-worktrees", "at-work");
    await rename(base, `${base}-away`);
    await symlink(`${base}-away`, base);
    expect(await command(uses())).toEqual(refused(UNRECOGNISED));
  });

  it.runIf(isolatedOne)("runs in a subdirectory of it that became a repository, and nowhere if that leads elsewhere right before it would start", async () => {
    const app = join(root, "app");
    git(app, "init", "-q");
    expect(await command(uses("app"), "natively", "pwd")).toEqual(ranIn(`${app}\n`));
    WHEN["right before it would start"](async () => { await rm(app, { recursive: true }); await symlink(join(at("work"), "app"), app); });
    expect(await command(uses("app"), "natively", "pwd")).toEqual(refused(UNAVAILABLE));
  });

  it.runIf(isolatedOne).each(EVERY)("runs nowhere when its subdirectory becomes a file %s", async (when) => {
    WHEN[when](() => intoFile(join(root, "app")));
    expect(await command(uses("app"))).toEqual(refused(LATE.includes(when) ? UNAVAILABLE : NO_DIRECTORY));
  });
});

describe("a command about a Task without a worktree", () => {
  it.each<[string, Location, () => unknown, Place]>([
    ["a repository", "at-work", () => {}, "work"],
    ["a repository without a commit", "at-notes", () => git(at("notes"), "init", "-q"), "notes"],
    ["no repository", "at-notes", () => {}, "notes"],
  ])("runs in its Location, in %s", async (_, location, change, place) => {
    await change();
    expect(await command(ofTask(location))).toEqual(ranIn(place));
  });

  // Not by this Host, which waits for the command (below), but by whoever else can.
  it.each(EVERY)("runs nowhere when the Task gets one %s, if it was to run in the checkout", async (when) => {
    // Right after it has what it holds nothing is decided yet: it runs in the worktree.
    WHEN[when](() => prepare("work", "at-work"));
    expect(await command(ofTask("at-work"))).toEqual(when === EVERY[0] ? ranIn("a worktree") : refused(CHANGED));
  });

  it("runs nowhere when the Task gets one, also if its Location leads elsewhere exactly while that is looked for", async () => {
    const { identifyLocation } = locationPlace;
    let looks = 0;
    // Asked when it takes what it holds, and by either look for the worktree. After the last its Location leads to where there is none.
    vi.spyOn(locationPlace, "identifyLocation").mockImplementation(async (...input) => {
      const found = await identifyLocation(...input);
      if (++looks === 3) await lead("at-work", "notes");
      return found;
    });
    WHEN["while it is prepared"](() => prepare("work", "at-work"));
    WHEN["right before it would start"](() => lead("at-work", "work"));
    expect(await command(ofTask("at-work"))).toEqual(refused(CHANGED));
    expect(looks).toBe(3);
  });
});

/** Each is a worktree that is there, by its own Location, and is held to that until the command starts as where it runs is. */
describe("the attachments of a command", () => {
  const ATTACHMENT_CHANGED = "Error: workspace_attachment_repository_changed", IN_LINK = "Error: workspace_scope_symlink_or_outside_root";
  const ids = { "at-one": randomUUID(), "at-two": randomUUID(), "at-shared": randomUUID() }, AT = { "at-one": "one", "at-two": "two", "at-shared": "one" } as const;
  type Attached = keyof typeof ids;
  const treeOf = (location: Attached) => join(sandbox, "host", "task-worktrees", location, `workspace:${ids[location]}:1`);
  const attach = (location: Attached, access_mode: "read" | "write" = "write", cwd_subpath?: string) => {
    const one = isolated(location, ids[location]);
    return { ...one, access_mode, execution_workspace: { ...one.execution_workspace, ...(cwd_subpath ? { cwd_subpath } : {}) } };
  };
  /** Says which directory each of them is, by the path the command is told. */
  const READ = `for path in $(printf %s "$RAINVER_WORKSPACE_ACCESS" | grep -o '"path":"[^"]*"' | cut -d'"' -f4); do cat "$path/which"; done`;
  /** `app` of `at-one`'s, and all of `at-two`'s. */
  const both = (mode?: "read" | "write") => ({ workspace_access: [attach("at-one", mode, "app"), attach("at-two", mode)] });
  const BOTH = "app of at-one's\nat-two's\n";
  beforeEach(async () => {
    for (const place of REPOSITORIES) for (const directory of ["", "app"]) await writeFile(join(at(place), directory, "which"), `the checkout of ${place}\n`);
    for (const location of Object.keys(ids) as Attached[]) {
      const root = await prepare(AT[location], location, ids[location]);
      expect(root).toBe(treeOf(location));
      await writeFile(join(root, "which"), `${location}'s\n`);
      await writeFile(join(root, "app", "which"), `app of ${location}'s\n`);
    }
  });
  const register = async (location: Location, path: string) => { const config = (await loadConfig())!; await saveConfig({ ...config, workspaces: { ...config.workspaces, [location]: path } }); };
  /** Another worktree of the repository at `one`, and the entry of that. */
  const another = () => { git(at("one"), "worktree", "add", "-q", "--detach", join(sandbox, "another")); return join(at("one"), ".git", "worktrees", "another"); };
  const entryOf = (location: Attached) => readFileSync(join(treeOf(location), ".git"), "utf8").replace("gitdir: ", "").trim();

  /** What it is refused with up to the last look at the worktree itself; after that it has changed, whatever has. */
  const CHANGES: Array<[string, () => unknown, string]> = [
    ["the directory in it is a link into a repository that is held", async () => { const app = join(treeOf("at-one"), "app"); await rm(app, { recursive: true }); await symlink(join(at("work"), "app"), app); }, IN_LINK],
    ["the directory in it is a file", () => intoFile(join(treeOf("at-one"), "app")), `Error: ${NO_DIRECTORY}`],
    ["the directory in it is gone", () => rm(join(treeOf("at-one"), "app"), { recursive: true }), "ENOENT"],
    ["it is no worktree any more", () => rm(join(treeOf("at-one"), ".git")), UNRECOGNISED],
    ["it is gone", () => rename(treeOf("at-one"), `${treeOf("at-one")}-away`), "Error: execution_workspace_attachment_missing"],
    ["it is a link to the checkout", async () => { await rename(treeOf("at-one"), `${treeOf("at-one")}-away`); await symlink(at("one"), treeOf("at-one")); }, UNRECOGNISED],
    ["it names the entry of another worktree of its repository", () => writeFileSync(join(treeOf("at-one"), ".git"), `gitdir: ${another()}\n`), UNRECOGNISED],
    ["its entry is of another worktree", () => writeFileSync(join(entryOf("at-one"), "gitdir"), `${join(sandbox, "another", ".git")}\n`), UNRECOGNISED],
    ["its Location leads to the repository held for the command", () => lead("at-one", "work"), ATTACHMENT_CHANGED],
    ["its Location is registered as the repository held for the command", () => register("at-one", at("work")), ATTACHMENT_CHANGED],
    ["its Location is registered as another worktree of its repository", () => { another(); return register("at-one", join(sandbox, "another")); }, ATTACHMENT_CHANGED],
    ["its Location is unregistered", () => forgetWorkspace("at-one"), "Error: This Host has no registered attached workspace"],
    ["the Location of the other leads to the repository held for it", () => lead("at-two", "one"), ATTACHMENT_CHANGED],
    ["the other is no worktree any more", () => rm(join(treeOf("at-two"), ".git")), UNRECOGNISED],
  ];
  it.each(CHANGES.flatMap((each) => EVERY.map((when): [string, When, ...typeof each] => [each[0], when, ...each])))("keep it from starting when %s %s", async (_, when, _change, change, error) => {
    WHEN[when](change);
    expect(await command({ ...inPlace("at-work"), ...both() }, "natively", READ)).toEqual(refused(LATE.includes(when) ? ATTACHMENT_CHANGED : expect.stringContaining(error)));
  });

  it.each(UNUSABLE.flatMap(([what, change]) => LATE.map((when) => [what, when, change] as const)))("keep it from starting when of one %s %s", async (_, when, change) => {
    WHEN[when](() => change(treeOf("at-two")));
    expect(await command({ ...inPlace("at-work"), ...both() }, "natively", READ)).toEqual(refused(ATTACHMENT_CHANGED));
  });

  it.each(Object.keys(MODES).flatMap((mode) => [CHANGES[0]!, CHANGES[1]!, CHANGES[6]!, CHANGES[8]!].map(([what, change]): [string, string, () => unknown] => [mode, what, change])))("keep it from starting %s when %s right before", async (mode, _, change) => {
    WHEN["right before it would start"](change);
    expect(await command({ ...inPlace("at-work"), ...both(mode === "in a read-only namespace" ? "read" : "write") }, mode)).toEqual(refused(ATTACHMENT_CHANGED));
  });

  // Neither names a Location: only its attachments are looked at.
  it.each<[string, Partial<Request>]>([["in a directory of its own", { scratch_workspace: true }],
    ["in a managed workspace", { workspace: { kind: "managed", agent_id: randomUUID(), container: { kind: "conversation", id: randomUUID() } } as never }]])("are looked at again for a command %s", async (_, uses) => {
    expect(await command({ ...uses, ...both() }, "natively", READ)).toEqual(ranIn(BOTH));
    for (const when of EVERY) {
      WHEN[when](() => lead("at-one", "work"));
      expect(await command({ ...uses, ...both() }, "natively", READ), when).toEqual(refused(ATTACHMENT_CHANGED));
      await lead("at-one", "one");
    }
  });

  it("are not what it is refused for when where it runs has changed too", async () => {
    WHEN["right before it would start"](async () => { await lead("at-one", "work"); await lead("at-work", "spare"); });
    expect(await command({ ...inPlace("at-work"), ...both() })).toEqual(refused(CHANGED));
  });

  it.each(Object.keys(MODES))("are the worktrees that are there, and written only if they may be, %s", async (mode) => {
    const access = mode === "in a read-only namespace" ? "read" : "write";
    const shared = attach("at-shared", access), workspace_access = [...both(access).workspace_access, { ...shared, workspace_relative_path: "at-shared" }, { ...attach("at-one", access), mount_location_id: "alias" }];
    const result = await command({ ...inPlace("at-work"), workspace_access }, mode, `${READ}; cd "${treeOf("at-one")}"; (: > made) 2> /dev/null; git rev-parse HEAD`);
    expect(result).toEqual(ranIn(`${BOTH}at-shared's\nat-one's\n${commit}\n`));
    if (access === "write" || REAL) expect(existsSync(join(treeOf("at-one"), "made"))).toBe(access === "write");
    // Never their checkouts.
    for (const place of ["one", "two"] as const) expect(existsSync(join(at(place), "made"))).toBe(false);
  });

  it.each(EVERY)("are used when their Location leads where it did by another link, more is committed there, one is used and the directory in it becomes a repository, %s", async (when) => {
    WHEN[when](async () => {
      await lead("at-one", "one", "another-link");
      git(join(treeOf("at-one"), "app"), "init", "-q");
      git(at("two"), "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "more");
      await useIt(treeOf("at-one"));
      await changeProject(treeOf("at-two"));
    });
    expect(await command({ ...inPlace("at-work"), ...both() }, "natively", READ)).toEqual(ranIn(BOTH));
  });

  it("may be of the repository the command itself has a worktree of", async () => {
    const id = randomUUID(), root = await prepare("one", "at-one", id), beside = { ...attach("at-one", "write", "app") };
    await writeFile(join(root, "where"), "its own");
    expect(await command({ ...ofWorkspace("at-one", id), workspace_access: [beside] }, "natively", `cat where; ${READ}`)).toEqual(ranIn("its ownapp of at-one's\n"));
    // Its own is not the attachment's: each is held to its own entry.
    WHEN["right before it would start"](() => writeFileSync(join(treeOf("at-one"), ".git"), readFileSync(join(root, ".git"))));
    expect(await command({ ...ofWorkspace("at-one", id), workspace_access: [beside] }, "natively", READ)).toEqual(refused(ATTACHMENT_CHANGED));
  });

  it("are mounted as the last look found them, and nothing else is for them", async () => {
    const built = vi.spyOn(strictNamespace, "buildStrictNamespaceCommand");
    for (const access of ["write", "read"] as const) {
      const mode = access === "write" ? "on a strict Host" : "in a read-only namespace";
      expect(await command({ ...inPlace("at-work"), workspace_access: [attach("at-one", access, "app")] }, mode, READ)).toEqual(ranIn("app of at-one's\n"));
      const { binds, env } = built.mock.lastCall![0], mounted = access === "write" ? "read_write" : "read_only", root = treeOf("at-one");
      expect(binds.filter(({ path }) => path.startsWith(root) || path.startsWith(at("one")))).toEqual([
        { path: join(root, "app"), access: mounted }, { path: join(at("one"), ".git"), access: "read_only" }, { path: entryOf("at-one"), access: mounted },
      ]);
      expect(JSON.parse(env.RAINVER_WORKSPACE_ACCESS!)).toEqual([{ workspace_location_id: "at-one", access_mode: access, path: join(root, "app") }]);
    }
  });
});

/** A Run is let into its worktree by one lease until it is over, and has another only while that is prepared: a command waits for the latter. */
describe.each<[string, boolean]>([["a Task's worktree", false], ["an execution workspace", true]])("a command and what changes %s", (_, isolatedOne) => {
  const id = randomUUID(), ref = { id, generation: 1 };
  const task = taskLeaseKey("at-work", isolatedOne ? workspaceWorktreeKey(ref) : "task"), own = worktreeLeaseKey(task);
  const uses = isolatedOne ? ofWorkspace("at-work", id) : ofTask("at-work");
  const run = (more: Partial<Parameters<typeof launch>[2]> = {}, meanwhile?: () => unknown, lease?: string | null) => launch([], meanwhile, {
    workspace: { kind: "location", ...named("at-work"), ...(isolatedOne ? { execution_workspace: { ...ref, base_commit: commit } } : { worktree: { task_id: "task" } }) }, ...more,
  }, lease);
  const there = () => prepare("work", "at-work", isolatedOne ? id : undefined);
  /** Begun beside the test's own `command`, whose checks are for when nothing else runs. */
  const beside = (name: string, script = "cat where") => begin(name, runHostCommand({ request_id: name, timeout_seconds: 20, command: ["/bin/sh", "-c", script], ...uses }));
  const IN_WORKTREE = { exit_code: 0, stdout: "a worktree", error: null };
  /** Stops at a call of `prepareTaskWorktree` until it is let on. */
  function pausePreparing() {
    let letOn!: () => void;
    const on = new Promise<void>((resolve) => { letOn = resolve; }), { prepareTaskWorktree: actual } = taskWorktree;
    const preparing = vi.spyOn(taskWorktree, "prepareTaskWorktree").mockImplementationOnce(async (...input) => { await on; return actual(...input); });
    return { preparing, letOn };
  }

  it("does not look for it before a Run that is preparing it is done, and then runs in it", async () => {
    const { preparing, letOn } = pausePreparing();
    const launched = run();
    let answer;
    try {
      await eventually(() => expect(preparing).toHaveBeenCalled());
      answer = beside("command");
      await Promise.race([answer, eventually(() => expect(hasLeaseWaiters()).toBe(true))]);
    } finally { letOn(); }
    expect(await answer).toMatchObject(IN_WORKTREE);
    expect(await launched).toMatchObject({ done: { exit_code: 0 }, where: "a worktree" });
  });

  it("does not look for it before maintenance of it is done", async () => {
    const root = await there();
    let answer;
    await withTaskHeld(task, async () => {
      await rename(root, `${root}-away`);
      answer = beside("command");
      await Promise.race([answer, eventually(() => expect(hasLeaseWaiters()).toBe(true))]);
      await rename(`${root}-away`, root);
    });
    expect(await answer).toMatchObject(IN_WORKTREE);
  });

  it("keeps a Run and maintenance from changing it for as long as it runs, and lets who waited go first", async () => {
    await there();
    const order = join(sandbox, "order"), going = join(sandbox, "going");
    writeFileSync(going, "");
    const say = (name: string, until = "") => beside(name, `${until} cat where; printf '${name} ' >> ${order}`);
    const first = say("first", `while [ -e ${going} ]; do sleep 0.01; done;`);
    await eventually(() => expect(locationLease.isLeaseBusy(own)).toBe(true));
    const { preparing, letOn } = pausePreparing();
    let second;
    const launched = run({}, async () => {
      second = say("second");
      expect(await withTaskHeld(task, async () => "held")).toBeNull();
      expect(preparing).not.toHaveBeenCalled();
      await rm(going);
      await eventually(() => expect(preparing).toHaveBeenCalled());
      writeFileSync(order, "launch ", { flag: "a" });
      letOn();
    }, null);
    expect(await launched).toMatchObject({ done: { exit_code: 0 } });
    expect([await first, await second]).toMatchObject([IN_WORKTREE, IN_WORKTREE]);
    expect(readFileSync(order, "utf8")).toBe("first launch second ");
  });

  it("runs beside the Run that works in it", async () => {
    const running = join(sandbox, "running"), over = join(sandbox, "over");
    const script = `const fs = require("node:fs"); fs.writeFileSync(process.argv[1], ""); setInterval(() => { if (fs.existsSync(process.argv[2])) { console.log("{}"); process.exit(0); } }, 5);`;
    const launched = run({ argv: [process.execPath, "-e", script, running, over] });
    try {
      await eventually(() => expect(existsSync(running)).toBe(true));
      expect(locationLease.isLeaseBusy(task)).toBe(true);
      expect(await beside("command")).toMatchObject(IN_WORKTREE);
    } finally { writeFileSync(over, ""); }
    expect(await launched).toMatchObject({ done: { exit_code: 0 } });
  });

  it("waits for no other worktree", async () => {
    await there();
    for (const other of [taskLeaseKey("at-work", "other"), taskLeaseKey("at-one", "task")]) hold(worktreeLeaseKey(other));
    expect(await beside("command")).toMatchObject(IN_WORKTREE);
  });

  it("leaves a Run that waits for it to be stopped", async () => {
    await there();
    const release = hold(own);
    expect(await run({}, () => { stop(); release(); }, null)).toMatchObject({ done: { exit_code: 1, error: "This run was stopped while it waited for its workspace." }, ran: false });
    expect(await beside("command")).toMatchObject(IN_WORKTREE);
  });
});

describe("a command and a Run that is to bring its execution workspace up to date", () => {
  /** The workspace is there, and no Run is recorded in it; the command that is in it goes on until `over`. */
  async function idle() {
    const id = randomUUID(), access = { ...named("at-work"), execution_workspace: { id, generation: 1, sync_to_target: true, baseline_mode: "committed" as const } }, key = workspaceWorktreeKey(access.execution_workspace);
    await prepare("work", "at-work", id);
    await rm(join(sandbox, "host", "task-records", "at-work", `${key}.json`));
    const going = join(sandbox, "going"), over = () => rm(going, { force: true });
    writeFileSync(going, "");
    let answer: ReturnType<typeof runHostCommand> | undefined;
    /** Asked for while the Run has the worktree to prepare it, it is next. */
    const ask = async () => {
      answer = begin("command", runHostCommand({ request_id: "command", timeout_seconds: 20, command: ["/bin/sh", "-c", `while [ -e ${going} ]; do sleep 0.01; done; cat where`], ...ofWorkspace("at-work", id) }), over);
      await eventually(() => expect(hasLeaseWaiters()).toBe(true));
    };
    const task = taskLeaseKey("at-work", key);
    return { access, task, own: worktreeLeaseKey(task), ask, over, answer: () => answer, uses: { workspace: { kind: "location", ...access } } as const };
  }
  const IN_WORKTREE = { exit_code: 0, stdout: "a worktree", error: null };

  it.each(STOPS)("lets the Run be stopped when it %s for the command, which goes on", async (when) => {
    const { access, task, own, ask, over, answer, uses } = await idle();
    const stopped = stopAtWait(when, access, task, ask), launched = launch([], undefined, uses);
    await stopped;
    // The command is what has it.
    expect(locationLease.isLeaseBusy(own)).toBe(true);
    await over();
    expect(await launched).toMatchObject({ done: { exit_code: 1, error: "This run was stopped before it started." }, ran: false });
    expect(await answer()).toMatchObject(IN_WORKTREE);
  });

  it("has the Run wait for the command, and then start", async () => {
    const { ask, over, answer, uses } = await idle(), { recoverFirstWorkspaceLaunch } = workspaceLaunchIdentity;
    // Its preparation looks for earlier launches before it gives the worktree up to wait for its turn at the source.
    vi.spyOn(workspaceLaunchIdentity, "recoverFirstWorkspaceLaunch").mockImplementationOnce(async (...input) => { await ask(); return recoverFirstWorkspaceLaunch(...input); });
    const waiting = vi.fn(over);
    onQueued(waiting);
    expect(await launch([], undefined, uses)).toMatchObject({ done: { exit_code: 0 }, where: "a worktree" });
    expect(waiting).toHaveBeenCalledTimes(1);
    expect(await answer()).toMatchObject(IN_WORKTREE);
  });
});

it("in an execution workspace that is to be made of a checkout does not wait for the Run that writes there", async () => {
  const id = randomUUID();
  const launched = launch([], async () => {
    expect(await begin("command", runHostCommand({ request_id: "command", timeout_seconds: 20, command: ["true"], ...ofWorkspace("at-work", id) })))
      .toMatchObject({ exit_code: 1, error: "execution_workspace_missing" });
  }, { workspace: { kind: "location", ...named("at-work"), execution_workspace: { id, generation: 1, baseline_mode: "committed" } } }, "at-work");
  expect(await launched).toMatchObject({ done: { exit_code: 0 }, where: "a worktree" });
});

it("in a directory of its own waits for no Location, whatever is named beside it", async () => {
  const open = tryGateLocations(LOCATIONS, [], "alignment")!;
  try {
    const answer = begin("scratch", runHostCommand({ request_id: "scratch", scratch_workspace: true, workspace_location_id: "at-work", command: ["pwd"], timeout_seconds: 20 }));
    const waits = new Promise((resolve) => { setTimeout(resolve, 10_000, "it waits"); });
    expect(await Promise.race([answer, waits])).toMatchObject({ exit_code: 0, stdout: `${join(sandbox, "host", "commands", "scratch")}\n` });
  } finally { open(); }
});
