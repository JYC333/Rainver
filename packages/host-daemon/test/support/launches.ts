import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { REMOTE_CWD_PLACEHOLDER, type HostLaunchWorkspaceAccess, type HostRunDiffUpload } from "@rainver/protocol";
import * as config from "../../src/config.js";
import { loadConfig, saveConfig } from "../../src/config.js";
import { handleLaunch, handleTerminate, setEgressProxy, type LaunchFrame } from "../../src/execution.js";
import { executeWorkspaceCommand } from "../../src/executionWorkspace.js";
import * as gitDiff from "../../src/gitDiff.js";
import * as locationLease from "../../src/locationLease.js";
import { hasLeaseWaiters, isLeaseBusy, releaseLocationLeases, tryAcquireLease, tryGateLocations } from "../../src/locationLease.js";
import * as ordinaryToolRunAccess from "../../src/ordinaryToolRunAccess.js";
import * as readOnlyWorkspace from "../../src/readOnlyWorkspace.js";
import * as taskWorktree from "../../src/taskWorktree.js";
import { repositoryLeaseKey } from "../../src/repositoryGate.js";
import { workspaceWorktreeKey } from "../../src/worktreeIdentity.js";
import * as worktreePlace from "../../src/worktreePlace.js";

/**
 * Runs launched by this Host beside copies of one repository, for cases about
 * where a Location leads while they start. Every Location is reached through a
 * link, which a case leads elsewhere.
 */

/** Copies of one repository, so a commit or a worktree of one can be taken for another's. */
export const REPOSITORIES = ["work", "one", "two", "spare"] as const;
export type Place = (typeof REPOSITORIES)[number] | "notes" | "papers";
/** Each is registered with this Host, but `at-shared`, which is named by its path in the shared workspace root. */
export type Location = "at-work" | "at-one" | "at-two" | "at-notes" | "at-shared";
export const HOME: Record<Location, Place> = { "at-work": "work", "at-one": "one", "at-two": "two", "at-notes": "notes", "at-shared": "one" };
export const LOCATIONS = Object.keys(HOME) as Location[];
/** The file an input is. Its name is another in its address, where a space, `#`, `%`, `?` and what is not ASCII are encoded. */
export const INPUT = "the input #1, 100%25 输入?.txt";

export let sandbox = "", commit: string;
let server: Server | undefined;
export const at = (place: Place) => join(sandbox, place);
export const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
export async function lead(location: Location, place: Place, through?: string): Promise<void> {
  await rm(join(sandbox, location), { force: true });
  if (through) await symlink(at(place), join(sandbox, through));
  await symlink(through ? join(sandbox, through) : at(place), join(sandbox, location));
}

/**
 * Leads it to a copy of `spare` through a `..` that is the parent of where a
 * link led, not of the link: as text the same path is `spare`. Answers with the copy.
 */
export async function leadUp(location: Location): Promise<string> {
  const directory = join(sandbox, "deep", "spare");
  await mkdir(join(sandbox, "deep", "sub"), { recursive: true });
  await cp(at("spare"), directory, { recursive: true });
  for (const name of ["where", "in-deep"]) await writeFile(join(directory, name), "deep");
  await symlink(join("deep", "sub"), join(sandbox, "mid"));
  await rm(join(sandbox, location));
  await symlink("mid/../spare", join(sandbox, location));
  return directory;
}
/** The same through something that is not there, which leads nowhere. */
export async function leadNowhere(location: Location): Promise<void> {
  await rm(join(sandbox, location));
  await symlink("absent/../spare", join(sandbox, location));
}

/** What a case has under way, by name, and how to end it. */
const begun = new Set<string>(), ends: Array<() => void> = [];
export function begin<T>(name: string, work: Promise<T>, end?: () => void): Promise<T> {
  const over = () => { begun.delete(name); };
  begun.add(name);
  if (end) ends.push(end);
  void work.then(over, over);
  return work;
}
/** Takes a lease others are to wait for. The case lets go of it with the answer, or `afterEach` does. */
export function hold(key: string): () => void {
  expect(tryAcquireLease(key, "test"), `${key} is free`).toBe(true);
  const release = () => releaseLocationLeases([key], "test");
  ends.push(release);
  return release;
}
export const eventually = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 10_000, interval: 5 }) as Promise<T>;
/** What was delivered of the workspaces: what a Run changed, and where it found it. */
export const delivered: HostRunDiffUpload[] = [];
/** The Runs whose way out of this Host is open. */
export const egress = new Set<string>();

/** How long what a case began is waited for before it is said not to end. Only the first wait for the same work is that long. */
const PATIENCE = 20_000;
let patience = PATIENCE;
/**
 * Takes away what a case stood on: its directories, its environment and its
 * mocks. Not before all it began is over and holds nothing: until then this
 * says what is not, and leaves everything in place under it.
 */
async function clear(): Promise<void> {
  if (!sandbox) return;
  const timeout = patience;
  patience = 0;
  await vi.waitFor(() => {
    expect([...begun], "still under way").toEqual([]);
    expect(free(), "nothing is held").toBe(true);
  }, { timeout, interval: 5 });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setEgressProxy(null);
  egress.clear();
  delivered.length = 0;
  server?.close();
  await rm(sandbox, { recursive: true, force: true });
  sandbox = "";
  patience = PATIENCE;
}

/** Every case of the file that calls this has it all to itself. */
export function setUpLaunches(): void {
  beforeEach(async () => {
    // Nothing, unless the case before did not end: it has by now, or this one does not begin beside it.
    await clear();
    sandbox = await realpath(await mkdtemp(join(tmpdir(), "rainver-attachments-")));
    await mkdir(join(sandbox, "host"));
    for (const place of ["work/app", "notes", "papers"]) await mkdir(join(sandbox, place), { recursive: true });
    await writeFile(join(at("work"), "app", "a.txt"), "a\n");
    await writeFile(join(at("work"), "where"), "a worktree");
    git(at("work"), "init", "-q", "-b", "main");
    git(at("work"), "add", ".");
    git(at("work"), "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "-m", "initial");
    commit = git(at("work"), "rev-parse", "HEAD");
    for (const copy of REPOSITORIES.slice(1)) await cp(at("work"), at(copy), { recursive: true });
    for (const place of [...REPOSITORIES, "notes", "papers"] as const) await writeFile(join(at(place), "where"), place);
    for (const place of REPOSITORIES) {
      await writeFile(join(at(place), "app", INPUT), `input of ${place}`);
      await symlink(INPUT, join(at(place), "app", "alias"));
      await symlink(at("papers"), join(at(place), "out"));
    }
    for (const location of LOCATIONS) await lead(location, HOME[location]);
    const listening = server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8").on("data", (chunk) => { body += chunk; }).on("end", () => {
        if (request.url?.endsWith("/diff")) delivered.push(JSON.parse(body));
        response.end("{}");
      });
    });
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    const { port } = listening.address() as { port: number };
    vi.stubEnv("RAINVER_HOST_CONFIG_DIR", join(sandbox, "host"));
    vi.stubEnv("RAINVER_HOST_WORKSPACES_ROOT", sandbox);
    setEgressProxy({
      address: "127.0.0.1:1", grant: (id, profile) => { egress.add(id); return { token: "test", profile }; }, revoke: (id) => { egress.delete(id); },
      log: () => [], clearLog: () => {}, close: async () => {},
    });
    await saveConfig({
      server_url: `http://127.0.0.1:${port}`, host_id: "host", token: "test", trust: "trusted",
      workspaces: Object.fromEntries(LOCATIONS.filter((location) => location !== "at-shared").map((location) => [location, join(sandbox, location)])),
    });
  });
  afterEach(async () => {
    for (const end of ends.splice(0)) end();
    await clear();
  });
}

export const ordinary = (location: Location, access_mode: "read" | "write" = "write"): HostLaunchWorkspaceAccess => ({
  workspace_location_id: location, access_mode, ...(location === "at-shared" ? { workspace_relative_path: location } : {}),
});
export const isolated = (location: Location, id = randomUUID()) => ({ ...ordinary(location), execution_workspace: { id, generation: 1, base_commit: commit } });
/** Whether nothing holds any of the Locations or repositories: an alignment of each could start. */
export function free(places: readonly Place[] = REPOSITORIES, locations: Location[] = LOCATIONS): boolean {
  const release = tryGateLocations(locations, places.map((place) => repositoryLeaseKey(join(at(place), ".git"))), "test");
  release?.();
  return release !== null;
}

/**
 * What a Run was given: where it was told it works, the paths of its
 * attachments, which place the first one is (or, without any, the one it works
 * in), its input and what is at the address of that.
 */
interface Told { cwd: string; paths: string[]; where: string; input: { uri: string } | null; read: string | null }
/** Tells that. A Run that cannot read what it was given fails. */
const TELL = `
  const { readFileSync } = require("node:fs"), { join } = require("node:path"), { fileURLToPath } = require("node:url");
  const paths = JSON.parse(process.env.RAINVER_WORKSPACE_ACCESS ?? "[]").map(({ path }) => path), prompt = readFileSync(0, "utf8");
  const input = prompt ? JSON.parse(prompt) : null;
  process.stdout.write(JSON.stringify({
    cwd: process.argv[1], paths, where: readFileSync(join(paths[0] ?? ".", "where"), "utf8"), input, read: input && readFileSync(fileURLToPath(input.uri), "utf8"),
  }));`;
/** Stops the Run launched last. */
export let stop: () => void;
/**
 * Launches a Run, in `at-work` itself unless `uses` says otherwise;
 * `meanwhile` happens while it waits for `lease`, after it has decided what to
 * lease. With `null` something else keeps it waiting. Answers with what the Run
 * told, and how often it was said to be over.
 */
export async function launch(workspace_access: HostLaunchWorkspaceAccess[], meanwhile?: () => unknown, uses: Partial<LaunchFrame> = {}, lease: string | null = uses.workspace_location_id ?? "at-work") {
  const frames: Array<Record<string, unknown>> = [], logs: string[] = [], id = randomUUID();
  const release = meanwhile && lease ? hold(lease) : undefined;
  stop = () => handleTerminate({ run_id: uses.run_id ?? id, launch_id: `launch-${id}`, force: true });
  let completed!: () => void;
  const complete = new Promise<void>((resolve) => { completed = resolve; });
  const launched = handleLaunch({
    run_id: id, launch_id: `launch-${id}`, workspace_location_id: "at-work", workspace_access,
    argv: [process.execPath, "-e", TELL, REMOTE_CWD_PLACEHOLDER], ...uses,
  }, (frame) => { frames.push(frame as never); if (frame.type === "complete") completed(); }, (line) => logs.push(line));
  void begin(`Run ${id}`, Promise.all([launched, complete]), stop);
  if (meanwhile) {
    await eventually(() => expect(frames).toContainEqual(expect.objectContaining({ type: "waiting_for_workspace" })));
    await meanwhile();
    release?.();
  }
  const done = await eventually(() => frames.find((frame) => frame.type === "complete") ?? expect.fail("not complete"));
  await eventually(() => expect([free(), egress.size], "nothing of the Run is held").toEqual([true, 0]));
  const output = frames.filter((frame) => frame.type === "output").map((frame) => frame.chunk).join("");
  return { done, answers: frames.filter((frame) => frame.type === "complete").length, logs: logs.join("\n"), ran: frames.some((frame) => frame.type === "launched"), ...(done.exit_code === 0 ? JSON.parse(output) as Told : {}) };
}
/** What the server asks to settle an isolated workspace, with what it was told of its launch or without. */
export const settle = async (run_id: string, { workspace_location_id, execution_workspace }: HostLaunchWorkspaceAccess, launch_sequence?: number, place: Place = "work") => {
  const command = { type: "execution_workspace_command", request_id: randomUUID(), operation_id: randomUUID(), run_id, retain_branch: true, workspace: { kind: "location", workspace_location_id, execution_workspace: execution_workspace! } } as const;
  const { launch_info } = await executeWorkspaceCommand(at(place), { ...command, action: "inspect" }) as { launch_info?: unknown };
  const { ok, commit } = await executeWorkspaceCommand(at(place), { ...command, action: "checkpoint", launch_sequence, author: { name: "Agent", email: "agent@example.test" }, message: "saved" });
  return { launch_info, ok, commit };
};
/** How many worktrees each repository has. */
export const worktrees = () => REPOSITORIES.map((place) => git(at(place), "worktree", "list").split("\n").length - 1);

export const READ_ONLY: Partial<LaunchFrame> = { isolation: { sandbox_mode: "read_only", egress_profile: "default" } };
export const READ_WRITE: Partial<LaunchFrame> = { isolation: { sandbox_mode: "read_write", egress_profile: "default" } };
/**
 * Lets a read-only Run start, and answers with what it had mounted: each
 * path in its namespace with the directory there. The namespace is a real
 * one where the read-only cases of this machine are asked for.
 */
export async function namespaced(): Promise<() => Promise<Array<[path: string, directory: string]>>> {
  const bwrap = join(sandbox, "bwrap");
  const enter = process.env.PERSONAL_READONLY_OS === "1" ? 'exec /usr/bin/bwrap "$@"' : 'while [ "$1" != -- ]; do shift; done\nshift\nexec "$@"';
  await writeFile(bwrap, `#!/bin/sh -e\ncase "$*" in *RAINVER_WORKSPACE_ACCESS*) printf '%s\\n' "$@" > "$0.args";; esac\n${enter}\n`, { mode: 0o755 });
  vi.stubEnv("RAINVER_HOST_BWRAP", bwrap);
  vi.spyOn(readOnlyWorkspace, "probeReadOnlyWorkspace").mockResolvedValue({ supported: true, mechanism: "bwrap-v1", reason: null });
  return async () => {
    const args = (await readFile(`${bwrap}.args`, "utf8")).split("\n");
    return args.flatMap((arg, i) => (arg === "--ro-bind" ? [[args[i + 2]!, args[i + 1]!] as [string, string]] : []));
  };
}
/** `change` happens in the last step of a launch that takes time, when all else of it is ready: reading where the workspace stands. One that may write in a worktree of its own has no such step. */
export function atTheEnd(change: () => unknown): void {
  const { captureWorkspaceTree } = gitDiff, { captureReadOnlyBasis } = readOnlyWorkspace;
  vi.spyOn(gitDiff, "captureWorkspaceTree").mockImplementationOnce(async (...args) => { await change(); return captureWorkspaceTree(...args); });
  vi.spyOn(readOnlyWorkspace, "captureReadOnlyBasis").mockImplementationOnce(async (...args) => { await change(); return captureReadOnlyBasis(...args); });
}

/** `change` happens in the last look at what a launch uses, once Git has answered for all of it: what is registered is read after that, and is its last wait. */
export function atTheLastLook(change: () => unknown): void {
  const { refusedUse } = worktreePlace;
  vi.spyOn(worktreePlace, "refusedUse").mockImplementationOnce((uses) => {
    vi.spyOn(config, "loadConfig").mockImplementationOnce(async () => { await change(); return loadConfig(); });
    return refusedUse(uses);
  });
}

/** `change` happens while a launch is prepared: its leases are held, its worktree is ready, and it is not about to start yet. */
export function whilePreparing(change: () => unknown): void {
  const { prepareRunOrdinaryTools } = ordinaryToolRunAccess;
  vi.spyOn(ordinaryToolRunAccess, "prepareRunOrdinaryTools").mockImplementationOnce(async (...args) => { await change(); return prepareRunOrdinaryTools(...args); });
}

/** `then` happens each time a launch has come to wait for a lease. */
export function onQueued(then: () => unknown): void {
  const { acquireLocationLeases } = locationLease;
  vi.spyOn(locationLease, "acquireLocationLeases").mockImplementation((ids, attempt, queued, shared) =>
    acquireLocationLeases(ids, attempt, () => { queued(); if (attempt.launchId.startsWith("launch-")) setImmediate(then); }, shared));
}
/** When a launch is stopped that has its leases and is to wait for another, of an isolated workspace it prepares. */
export const STOPS = ["is about to wait", "waits"] as const;
/**
 * Stops the launch then, while someone else has the worktree of the workspace.
 * What is answered is over once nothing of the launch waits or is held any
 * more, `held` being a lease it has throughout; whoever has the worktree still
 * does then.
 */
export function stopAtWait(when: (typeof STOPS)[number], { workspace_location_id, execution_workspace }: Pick<HostLaunchWorkspaceAccess, "workspace_location_id" | "execution_workspace">, held: string, before?: () => unknown): Promise<void> {
  const { readJson } = taskWorktree, record = join("task-records", workspace_location_id, `${workspaceWorktreeKey(execution_workspace!)}.json`);
  const reached = new Promise<void>((resolve) => {
    // Read by the preparation right before it decides what to wait for.
    vi.spyOn(taskWorktree, "readJson").mockImplementation(async (path) => {
      const found = await readJson(path);
      if (path.endsWith(record)) {
        await before?.();
        if (when === "waits") {
          onQueued(() => { stop(); resolve(); });
          return found;
        }
        stop();
        resolve();
      }
      return found;
    });
  });
  return reached.then(() => eventually(() => expect([hasLeaseWaiters(), isLeaseBusy(held)], "the launch waits, or holds something").toEqual([false, false])));
}

/** When something happens to a launch that has all it is to use: early enough for the last look to find it, or too late for what Git answers. */
export const LATE = { "while it is prepared": whilePreparing, "once Git has answered for the last time": atTheLastLook };
export type Late = keyof typeof LATE;

/** What makes the worktree at `root`, of the repository at `place`, no longer that repository's own by the entry it had. */
export const DISOWNED: Array<[string, (root: string, place: Place) => unknown]> = [
  ["it is no worktree any more", (root) => rm(join(root, ".git"))],
  ["it is gone", (root) => rename(root, `${root}-away`)],
  ["it is a link to the checkout", async (root, place) => { await rename(root, `${root}-away`); await symlink(at(place), root); }],
  ["it names the entry of another worktree of its repository", async (root, place) => { await writeFile(join(root, ".git"), `gitdir: ${another(place)}\n`); }],
  ["it has another entry of its own", async (root, place) => { const entry = another(place); await writeFile(join(entry, "gitdir"), `${join(root, ".git")}\n`); await writeFile(join(root, ".git"), `gitdir: ${entry}\n`); }],
  ["its entry is of another worktree", async (root) => { await writeFile(join(await entryOf(root), "gitdir"), `${join(sandbox, "another", ".git")}\n`); }],
];
/** What leaves the worktree at `root` with the entry that is its own, but Git, or what is to find the one from the other, with nothing it can use. */
export const UNUSABLE: Array<[string, (root: string) => unknown]> = [
  ["its entry does not say any more which repository it is of", async (root) => rm(join(await entryOf(root), "commondir"))],
  ["its entry names its repository through what is not there", async (root) => writeFile(join(await entryOf(root), "commondir"), "absent/../../..\n")],
  ["its entry has no HEAD any more", async (root) => rm(join(await entryOf(root), "HEAD"))],
  ["the HEAD of its entry names nothing", async (root) => writeFile(join(await entryOf(root), "HEAD"), "\n")],
  ["its repository has no objects any more", async (root) => { const common = join(await entryOf(root), "..", ".."); await rename(join(common, "objects"), join(common, "objects-away")); }],
  ["its entry names it through what is not there", async (root) => writeFile(join(await entryOf(root), "gitdir"), `${root}/absent/../.git\n`)],
];
/** The same of a worktree a person made and registered: what this Host asks of the entry of its own is no concern there. */
export const UNUSABLE_TO_GIT = UNUSABLE.slice(0, -1);
/** Has `notes` be another worktree of the repository at `work`, as a person can make and register one. */
export async function linkNotes(): Promise<void> {
  await rm(at("notes"), { recursive: true });
  git(at("work"), "worktree", "add", "-q", "--detach", at("notes"));
}
/** What does not: a commit, another branch, and its repository named by another path that leads there. */
export async function useIt(root: string): Promise<void> {
  git(root, "-c", "user.name=Person", "-c", "user.email=person@example.test", "commit", "-q", "--allow-empty", "-m", "more");
  git(root, "checkout", "-q", "-b", `other-${randomUUID()}`);
  const entry = await entryOf(root);
  await writeFile(join(entry, "commondir"), `${join(entry, "..", "..")}\n`);
}
/** What is no concern of Git's in the worktree at `root`, or above it, whatever it is called. */
export const OF_THE_PROJECT: Array<[string, (root: string) => unknown]> = [
  ["a file in it is called commondir", (root) => writeFile(join(root, "commondir"), "product data\n")],
  ["a file in it is called HEAD", (root) => writeFile(join(root, "HEAD"), "heads up\n")],
  ["it has all that a repository has but the objects", async (root) => { await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n"); await mkdir(join(root, "refs"), { recursive: true }); }],
  ["files in it look like an entry of no repository", async (root) => { await writeFile(join(root, "HEAD"), "ref: refs/heads/main\n"); await writeFile(join(root, "commondir"), "product data\n"); }],
  ["its .git names its entry by another path", async (root) => writeFile(join(root, ".git"), `gitdir: ${relative(root, await entryOf(root))}\n`)],
  ["the directory above it becomes a repository", (root) => git(join(root, ".."), "init", "-q")],
];
export async function changeProject(root: string): Promise<void> {
  for (const [, change] of OF_THE_PROJECT) await change(root);
}
/** Another worktree of the repository at `place`; answers with the entry of that. */
function another(place: Place): string {
  git(at(place), "worktree", "add", "-q", "--detach", join(sandbox, "another"));
  return join(at(place), ".git", "worktrees", "another");
}
/** The entry that the worktree at `root` names. */
export const entryOf = async (root: string) => (await readFile(join(root, ".git"), "utf8")).replace("gitdir: ", "").trim();
/** What a directory in a worktree can become that is none in it. */
export const NO_DIRECTORY: Array<[string, (directory: string) => unknown]> = [
  ["is a link into another repository", async (directory) => { await rm(directory, { recursive: true }); await symlink(join(at("work"), "app"), directory); }],
  ["is a file", async (directory) => { await rm(directory, { recursive: true }); await writeFile(directory, ""); }],
  ["is gone", (directory) => rm(directory, { recursive: true })],
];

/** An input in a Location, and the prompt that links it. */
export const input = ({ workspace_location_id, workspace_relative_path }: Pick<HostLaunchWorkspaceAccess, "workspace_location_id" | "workspace_relative_path">, relative_path: string): Partial<LaunchFrame> => ({
  input_resources: [{ input_id: "input", workspace_location_id, relative_path, name: "in", media_type: "text/plain", size_bytes: 1, ...(workspace_relative_path ? { workspace_relative_path } : {}) }],
  stdin: `${JSON.stringify({ type: "resource_link", uri: "rainver:conversation-input:input" })}\n`,
});
/** The Location as a frame names it. */
export const named = (location: Location) => ({ workspace_location_id: location, ...(location === "at-shared" ? { workspace_relative_path: location } : {}) });
