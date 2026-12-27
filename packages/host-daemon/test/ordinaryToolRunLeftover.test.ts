import { execFileSync, type ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveConfig } from "../src/config.js";
import { handleLaunch, hasInFlightRuns, runDirForTests } from "../src/execution.js";
import { isLeaseBusy } from "../src/locationLease.js";
import { closeAllOrdinaryAccountSessions, handleOrdinaryAccountRequest } from "../src/ordinaryToolAccounts.js";
import { handleOrdinaryToolAction } from "../src/ordinaryTools.js";
import { installManagedLark, seedAccount } from "./support/managedLark.js";
import { hasEnded } from "./support/processes.js";

/**
 * One case in a file of its own, because then it has a process of its own
 * (Vitest's `isolate`, its default). The daemon runs in that process and goes on
 * after a Run on its own terms: a single step of its last snapshot may take 30 s,
 * and it looks up its directories in the environment as it goes. A case that fails
 * can stop waiting before the daemon is through, and nothing here can stop the
 * daemon but the end of its process. So in that case nothing is taken from it, and
 * no other case follows it: Vitest ends the process, then the global setup removes
 * its HOME, and with it all that this case made.
 */
const ACCOUNT = "a".repeat(40);
let root: string;
let signs: string;
let savedEnv: NodeJS.ProcessEnv;
/** The diffs that the Run uploads, as the control plane would receive them. */
const uploads: string[] = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
  request.on("end", () => { if (request.url?.endsWith("/diff")) uploads.push(body); response.end("{}"); });
});
/** The processes that this one started, such as the daemon's Git, and that have not exited. */
const children = new Set<ChildProcess>();
/** The daemon was still at work when the case stopped waiting: what it starts now is ended at once. */
let abandoned = false;
subscribe("child_process", (message) => {
  const { process: child } = message as { process: ChildProcess };
  children.add(child);
  child.once("exit", () => children.delete(child));
  child.once("spawn", () => { if (abandoned) child.kill("SIGKILL"); });
});

const until = (check: () => boolean) => expect.poll(check, { timeout: 10_000, interval: 10 }).toBe(true);

/**
 * What is still at work. It does not ask for `complete`, which is what is tested.
 * The daemon comes first: once it is through, the runtime has exited, and before
 * that it wrote down which processes there are — none if it never started.
 */
function atWork() {
  const daemon = hasInFlightRuns();
  const file = join(signs, "processes");
  const processes = existsSync(file) ? readFileSync(file, "utf8").trim().split(" ").map(Number) : [];
  return { daemon, processes: processes.filter((pid) => !hasEnded(pid)) };
}

beforeEach(async () => {
  root = await mkdtemp(join(homedir(), "rainver-ordinary-run-"));
  signs = join(root, "signs");
  for (const directory of ["config", "tmp", "signs", "workspace"]) await mkdir(join(root, directory));
  savedEnv = { ...process.env };
  process.env.RAINVER_HOST_CONFIG_DIR = join(root, "config");
  process.env.TMPDIR = join(root, "tmp");
  process.env.PATH = "/usr/bin:/bin";
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
});

afterEach(async () => {
  vi.useRealTimers();
  // Both processes of the Run go when this is gone.
  await rm(join(signs, "going"), { force: true });
  try {
    await expect.poll(atWork, { timeout: 10_000, interval: 10 }).toEqual({ daemon: false, processes: [] });
  } catch (error) {
    // All stays as it is until this process ends. What it started would outlive it.
    abandoned = true;
    for (const child of children) child.kill("SIGKILL");
    throw error;
  }
  vi.restoreAllMocks();
  closeAllOrdinaryAccountSessions();
  await new Promise<void>((resolveClose) => { server.close(() => resolveClose()); server.closeAllConnections(); });
  process.env = savedEnv;
  await rm(root, { recursive: true, force: true });
});

it("finishes nothing — diff, Location, run directory, complete, tool or account — until a background command the Run left behind has exited", async () => {
  await installManagedLark();
  await seedAccount(ACCOUNT, "Alice");
  const workspace = join(root, "workspace");
  for (const args of [["init", "-q"], ["config", "user.email", "t@example.test"], ["config", "user.name", "t"], ["commit", "-q", "--allow-empty", "-m", "base"]]) {
    execFileSync("git", args, { cwd: workspace });
  }
  const port = (server.address() as { port: number }).port;
  await saveConfig({ server_url: `http://127.0.0.1:${port}`, host_id: "host-1", trust: "trusted", token: "t", workspaces: { "folder-1": workspace } });

  // The case and the command tell each other by files how far they are. Both
  // processes of the Run wait only as long as `going` is there.
  await writeFile(join(signs, "going"), "");
  const told = () => existsSync(join(signs, "told"));
  // The runtime starts a command with redirected stdio and exits once that
  // minds SIGTERM. Asked to stop, the command says so, and writes into the
  // workspace on its way out — a write the Run's diff must not miss.
  const runtime = `
    signs=$1
    wait_for() { while [ -e "$signs/going" ] && ! [ -e "$signs/$1" ]; do sleep 0.01; done; }
    (
      trap ': > "$signs/told"; wait_for release; echo late > late.txt; exit 0' TERM
      : > "$signs/ready"
      while [ -e "$signs/going" ]; do lark-cli whoami; sleep 0.05; done
    ) < /dev/null > /dev/null 2>&1 &
    echo $$ $! > "$signs/processes"
    wait_for ready
    echo $$`;
  const frames: Array<Record<string, unknown>> = [];
  const completed = () => frames.some((frame) => frame.type === "complete");
  // The daemon sends SIGKILL 5 s after SIGTERM. Its clock stands still, so the
  // command has as long as the case takes to look at what is held.
  vi.useFakeTimers({ toFake: ["Date"] });
  const kill = vi.spyOn(process, "kill");
  await handleLaunch({ run_id: "run-bg", launch_id: "launch-bg", workspace_location_id: "folder-1",
    argv: ["sh", "-c", runtime, "sh", signs], ordinary_tools: { accounts: [{ tool_id: "lark_cli", account_key: ACCOUNT }] } },
  (frame) => frames.push(frame as Record<string, unknown>), () => {});
  // Only what the runtime left behind is told to stop, so the runtime has exited.
  await until(told);
  const group = -Number(frames.flatMap((frame) => frame.type === "output" ? [frame.chunk] : []).join(""));
  const signals = () => kill.mock.calls.filter(([pid, signal]) => pid === group && signal !== 0).map(([, signal]) => signal);
  const looks = () => kill.mock.calls.filter(([pid, signal]) => pid === group && signal === 0).length;
  // The daemon has looked again since, and its command has not exited. Everything is still held.
  const before = looks();
  await until(() => looks() >= before + 2);
  expect(completed()).toBe(false);
  expect(isLeaseBusy("folder-1")).toBe(true);
  expect(existsSync(runDirForTests("run-bg"))).toBe(true);
  expect(existsSync(join(workspace, "late.txt"))).toBe(false);
  expect(await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: ACCOUNT, action: "logout" })).toMatchObject({ ok: false, error: "account_in_use_by_run" });
  expect(await handleOrdinaryToolAction({ action: "remove", tool_id: "lark_cli", source: "managed" }, () => {})).toMatchObject({ ok: false, error: expect.stringMatching(/in use/) });
  expect(uploads).toEqual([]);
  // Only once it has gone — its last write included — does the Run finish.
  await writeFile(join(signs, "release"), "");
  await until(completed);
  expect(signals()).toEqual(["SIGTERM"]);
  expect(await readFile(join(workspace, "late.txt"), "utf8")).toBe("late\n");
  expect(frames.find((frame) => frame.type === "complete")).toMatchObject({ exit_code: 0, error: null });
  expect(isLeaseBusy("folder-1")).toBe(false);
  expect(existsSync(runDirForTests("run-bg"))).toBe(false);
  expect((await handleOrdinaryAccountRequest({ tool_id: "lark_cli", account_key: ACCOUNT, action: "logout" })).ok).toBe(true);
  expect((await handleOrdinaryToolAction({ action: "remove", tool_id: "lark_cli", source: "managed" }, () => {})).ok).toBe(true);
  // The diff the Run reported includes the write made after its runtime exited.
  expect(uploads.some((body) => body.includes("late.txt"))).toBe(true);
});
