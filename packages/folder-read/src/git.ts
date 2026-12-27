import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { GitChangedFile } from "./types.js";

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
  /**
   * The command was stopped before it finished — at its timeout or at the
   * caller's output limit — so `stdout` is at most a prefix of what it would
   * have written.
   */
  incomplete?: boolean;
  /** `onStdout` asked to stop: the caller has read all it wanted. */
  stopped?: boolean;
}

export class GitCommandError extends Error {
  readonly args: readonly string[];
  readonly code: number;
  constructor(args: readonly string[], code: number, message: string) {
    super(message);
    this.args = args;
    this.code = code;
    this.name = "GitCommandError";
  }
}

export interface RunGitOptions {
  /** Bounded Git blob reads use base64 without decoding arbitrary bytes as UTF-8. */
  outputEncoding?:"utf8"|"base64";
  /** Extra variables layered over the process environment (e.g. `GIT_INDEX_FILE`). */
  env?: Record<string, string>;
  /**
   * Stop the command once its stdout has grown past this many bytes, and
   * answer with the prefix read so far marked `incomplete`. Without it the
   * whole output is held in memory before any caller can bound it.
   */
  maxOutputBytes?: number;
  /** Written to stdin, then stdin is closed (e.g. `cat-file --batch-check`). Without it stdin is ignored. */
  input?: string | Uint8Array;
  /**
   * Stream stdout to the caller instead of holding it: each chunk is handed
   * over and not kept (`stdout` stays empty). Returning false stops the
   * command at once; the result is then marked `stopped`, not `incomplete`.
   * `maxOutputBytes` does not apply.
   */
  onStdout?: (chunk: Buffer) => boolean;
}

export async function runGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = 30_000,
  options: RunGitOptions = {},
): Promise<CommandResult> {
  return runCommand("git", args, cwd, timeoutMs, options);
}

/**
 * Git run by a trusted process (the daemon, the server) inside a checkout an
 * Agent may have written to. A Run that can write `.git/` can make git execute
 * a command of its choosing — a hook, an fsmonitor, a clean/smudge filter
 * driver — and git would run it as whoever called git, outside any namespace
 * the Run itself was confined to (B62/B63). So every such call:
 *
 * - disables hooks and the fsmonitor;
 * - reads which filter drivers the repository's own configuration defines
 *   (`git config --show-scope --get-regexp`, which executes nothing) and
 *   blanks each one that does not come from the machine's global or system
 *   configuration — those are the owner's, `git lfs` among them;
 * - refuses a checkout whose own configuration sets `core.worktree`, which
 *   would point status, `add` and checkout at a directory other than the one
 *   named;
 * - passes `--ignore-submodules=dirty` to `status` and `diff`: to tell whether
 *   a nested repository's work tree is dirty git runs `status` inside it,
 *   under that repository's own configuration, which none of the above
 *   reaches. A nested repository whose commit moved still shows — only its
 *   uncommitted edits are not looked at;
 *
 * and a diff passes `--no-ext-diff --no-textconv` at its call site. The
 * overrides travel as `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`
 * rather than `-c`, which a driver name containing `=` would split wrongly
 * (the fixed ones go as `-c` as well). It fails closed: git older than
 * 2.31 ignores that environment, and a configuration the probe could not
 * read is one whose drivers are unknown, so either refuses the checkout.
 */
const FIXED_OVERRIDES: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  // A nested repository whose commit moved is shown as its commit ids only:
  // `diff.submodule=diff` or a status summary would run git inside it, under
  // its own configuration (an external diff, a textconv, a clean filter).
  ["diff.submodule", "short"],
  ["status.submoduleSummary", "false"],
  // A checkout, reset or merge would otherwise also update each nested
  // repository — under its own configuration, filters included.
  ["submodule.recurse", "false"],
  // A command that writes objects or refs (a merge, a commit) may start
  // `git maintenance run --auto`, which under the checkout's own `gc.*`
  // configuration prunes worktrees, objects and reflogs.
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
];
const TRUSTED_CONFIG_SCOPES = new Set(["global", "system"]);

export class UntrustedCheckoutConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UntrustedCheckoutConfigError";
  }
}

/**
 * The configuration overrides a checkout needs before git may run in it, as
 * environment. Throws `UntrustedCheckoutConfigError` for a checkout git must
 * not be run in at all. Outside a repository there is no local configuration
 * and only the fixed overrides apply.
 */
export async function untrustedCheckoutGitEnv(cwd: string, timeoutMs = 10_000): Promise<Record<string, string>> {
  await requireEnvironmentConfigGit();
  const overrides: Array<readonly [string, string]> = [...FIXED_OVERRIDES];
  const probe = await runGit(
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "config", "-z", "--show-scope", "--get-regexp", "^(filter\\..*|core\\.worktree)$"],
    cwd,
    timeoutMs,
  );
  // 0: something matched; 1: nothing did. Anything else — a configuration git
  // cannot read, a probe that did not finish — leaves the drivers unknown.
  if (probe.code !== 0 && probe.code !== 1) {
    throw new UntrustedCheckoutConfigError(`Rainver could not read this checkout's git configuration (git exited ${probe.code}); it does not run git in it.`);
  }
  if (probe.code === 0) {
    const drivers = new Set<string>();
    // `-z`: scope NUL key LF value NUL, repeated.
    const fields = probe.stdout.split("\0");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const scope = fields[index]!;
      const entry = fields[index + 1]!;
      if (TRUSTED_CONFIG_SCOPES.has(scope)) continue;
      const key = entry.split("\n", 1)[0]!;
      if (key.toLowerCase() === "core.worktree") {
        throw new UntrustedCheckoutConfigError("This checkout's own configuration sets core.worktree; Rainver does not run git in it.");
      }
      const match = /^filter\.(.+)\.[^.]+$/s.exec(key);
      if (match) drivers.add(match[1]!);
    }
    for (const driver of drivers) {
      overrides.push(
        [`filter.${driver}.clean`, ""],
        [`filter.${driver}.smudge`, ""],
        [`filter.${driver}.process`, ""],
        [`filter.${driver}.required`, "false"],
      );
    }
  }
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(overrides.length) };
  overrides.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** `GIT_CONFIG_COUNT` configuration arrived in git 2.31; before it the overrides would be ignored. */
const MINIMUM_GIT = [2, 31] as const;
/**
 * The host's git version, once it has been read. Asked in the system's
 * temporary directory, not a caller's checkout (which may not exist); only a
 * version actually read is kept, so a git that could not be started this once
 * is asked again next time rather than refusing every call until a restart.
 */
let gitVersion: readonly [number, number] | null = null;

async function requireEnvironmentConfigGit(): Promise<void> {
  if (!gitVersion) {
    const result = await runGit(["version"], tmpdir(), 10_000);
    const match = /git version (\d+)\.(\d+)/.exec(result.stdout);
    if (!match) {
      throw new UntrustedCheckoutConfigError(
        `git's version could not be read (${result.stdout.trim() || result.stderr.trim() || `exit ${result.code}`}); Rainver does not run git in a checkout an Agent may write without knowing it.`,
      );
    }
    gitVersion = [Number(match[1]), Number(match[2])];
  }
  const [major, minor] = gitVersion;
  if (major > MINIMUM_GIT[0] || (major === MINIMUM_GIT[0] && minor >= MINIMUM_GIT[1])) return;
  throw new UntrustedCheckoutConfigError(
    `git ${major}.${minor} is older than ${MINIMUM_GIT.join(".")}; Rainver needs git ${MINIMUM_GIT.join(".")} or newer to run git in a checkout an Agent may write.`,
  );
}

/**
 * `runGit` for a checkout an Agent may have written; see
 * `untrustedCheckoutGitEnv`. A refused checkout answers like a failed git
 * command (exit 128) rather than throwing, as every other git failure here does.
 */
export async function runLocationGit(
  args: readonly string[],
  cwd: string,
  timeoutMs = 30_000,
  options: RunGitOptions = {},
): Promise<CommandResult> {
  let env: Record<string, string>;
  try {
    env = await untrustedCheckoutGitEnv(cwd, Math.min(timeoutMs, 10_000));
  } catch (error) {
    if (error instanceof UntrustedCheckoutConfigError) return { code: 128, stdout: "", stderr: error.message };
    throw error;
  }
  const [command, ...rest] = args;
  const effective = [
    ...FIXED_OVERRIDES.flatMap(([key, value]) => ["-c", `${key}=${value}`]),
    ...(command === "status" || command === "diff" ? [command, "--ignore-submodules=dirty", ...rest] : args),
  ];
  return runGit(effective, cwd, timeoutMs, { ...options, env: { ...options.env, ...env } });
}

/** `gitOutput` through `runLocationGit`. */
export async function locationGitOutput(
  args: readonly string[],
  cwd: string,
  timeoutMs = 30_000,
): Promise<string> {
  const result = await runLocationGit(args, cwd, timeoutMs);
  if (result.code !== 0) {
    throw new GitCommandError(
      args,
      result.code,
      `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.slice(0, 400)}`,
    );
  }
  return result.stdout;
}

export async function gitOutput(
  args: readonly string[],
  cwd: string,
  timeoutMs = 30_000,
): Promise<string> {
  const result = await runGit(args, cwd, timeoutMs);
  if (result.code !== 0) {
    throw new GitCommandError(
      args,
      result.code,
      `git ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.slice(0, 400)}`,
    );
  }
  return result.stdout;
}

export async function isGitRepo(path: string): Promise<boolean> {
  try {
    const result = await runLocationGit(["rev-parse", "--is-inside-work-tree"], path, 10_000);
    return result.code === 0;
  } catch {
    return false;
  }
}

/** Ensure an application-managed directory has a usable, empty initial baseline.
 * Never stages files or reads/writes the person's index; existing history stays. */
export async function ensureGitRepository(path: string): Promise<boolean> {
  const directory = await lstat(path).catch(() => null);
  if (!directory?.isDirectory() || directory.isSymbolicLink()) return false;
  const root = await realpath(path), dotGit = join(root, ".git");
  let own = await lstat(dotGit).catch(() => null);
  if (!own) {
    if ((await runLocationGit(["init", "--quiet"], root, 30_000)).code !== 0) return false;
    own = await lstat(dotGit).catch(() => null);
  }
  // Linked worktrees, redirected Git dirs and corrupt HEADs are not fresh folders.
  if (!own?.isDirectory() || own.isSymbolicLink()) return false;
  const prefix = await runLocationGit(["rev-parse", "--show-prefix"], root);
  const common = await runLocationGit(["rev-parse", "--git-common-dir"], root);
  if (prefix.code !== 0 || prefix.stdout !== "\n" || common.code !== 0
    || await realpath(resolve(root, common.stdout.replace(/\n$/, ""))).catch(() => null) !== dotGit) return false;
  const head = () => runLocationGit(["rev-parse", "--verify", "HEAD^{commit}"], root);
  if ((await head()).code === 0) return true;
  const pointer = await lstat(join(dotGit, "HEAD")).catch(() => null);
  if (!pointer?.isFile() || pointer.isSymbolicLink()) return false;
  const symbolic = await runLocationGit(["symbolic-ref", "--quiet", "HEAD"], root);
  const ref = symbolic.stdout.trim();
  if (symbolic.code !== 0 || !ref.startsWith("refs/heads/")
    || (await runLocationGit(["check-ref-format", ref], root)).code !== 0) return false;
  const refs = await runLocationGit(["for-each-ref", "--count=1", "--format=%(refname)"], root);
  if (refs.code !== 0 || refs.stdout.trim()) return (await head()).code === 0;
  // A loose dangling or symbolic branch must not be replaced as if it were absent.
  if (await lstat(join(dotGit, ref)).catch(() => null)) return false;
  const parts = ref.split("/");
  for (let i = 1; i < parts.length; i++) {
    const part = parts.slice(0, i).join("/");
    const info = await lstat(join(dotGit, part)).catch(() => null);
    if (info && (!info.isDirectory() || info.isSymbolicLink())) return false;
  }
  const tree = await runLocationGit(["mktree"], root, 30_000, { input: "" });
  if (tree.code !== 0) return false;
  const commit = await runLocationGit(["commit-tree", "--no-gpg-sign", tree.stdout.trim(), "-m", "Initialize Rainver managed workspace"], root, 30_000,
    { env: { GIT_AUTHOR_NAME: "Rainver", GIT_AUTHOR_EMAIL: "rainver@localhost", GIT_COMMITTER_NAME: "Rainver", GIT_COMMITTER_EMAIL: "rainver@localhost" } });
  if (commit.code !== 0) return false;
  const oid = commit.stdout.trim();
  await runLocationGit(["update-ref", "--no-deref", ref, oid, "0".repeat(oid.length)], root);
  // Another initializer may win the create-only ref transaction. Either way,
  // a real HEAD is required; existing commits and every worktree/index byte stay.
  return (await head()).code === 0;
}

/**
 * Parses `git status --porcelain=v1 -z`: NUL-separated `XY path` entries, with
 * a rename or copy followed by one more field holding its original path. The
 * NUL form is what keeps names raw — the line form quotes and octal-escapes
 * any non-ASCII name and writes a rename as `old -> new`.
 */
export function parsePorcelain(output: string): GitChangedFile[] {
  const result: GitChangedFile[] = [];
  const fields = output.split("\0");
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    // The original path of a rename or copy is its own field; it names no
    // second changed file.
    if (xy.includes("R") || xy.includes("C")) index += 1;
    let status = "modified";
    if (xy.includes("?")) status = "untracked";
    else if (xy.includes("R")) status = "renamed";
    else if (xy.includes("D")) status = "deleted";
    else if (xy.includes("A")) status = "added";
    result.push({ path, status });
  }
  return result;
}

async function runCommand(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  options: RunGitOptions = {},
): Promise<CommandResult> {
  return new Promise((resolveResult) => {
    let stdout = "";
    const chunks:Buffer[]=[];
    const output=()=>options.outputEncoding==='base64'?Buffer.concat(chunks).toString('base64'):stdout;
    const append=(chunk:Buffer)=>{if(options.outputEncoding==='base64')chunks.push(Buffer.from(chunk));else stdout+=chunk.toString('utf8');};
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout;
    const child = spawn(command, [...args], {
      cwd,
      shell: false,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    });
    if (options.input !== undefined) {
      // A child that exits before reading stdin answers through `close`, not an EPIPE crash.
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input);
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (options.onStdout) {
        if (options.onStdout(chunk) === false) {
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          resolveResult({ code: -1, stdout: "", stderr, stopped: true });
        }
        return;
      }
      stdoutBytes += chunk.byteLength;
      const limit = options.maxOutputBytes;
      if (limit !== undefined && stdoutBytes > limit) {
        const room = Math.max(0, limit - (stdoutBytes - chunk.byteLength));
        append(chunk.subarray(0,room));
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        resolveResult({ code: -1, stdout:output(), stderr: stderr || "Command output exceeded the limit.", incomplete: true });
        return;
      }
      append(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ code: -1, stdout:output(), stderr: error.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({ code: code ?? -1, stdout:output(), stderr });
    });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolveResult({ code: -1, stdout:output(), stderr: stderr || "Command timed out.", incomplete: true });
    }, timeoutMs);
  });
}
