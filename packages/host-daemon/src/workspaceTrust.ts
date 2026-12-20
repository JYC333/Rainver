import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { configDir } from "./config.js";

/**
 * One Host-wide answer to "may this Run's CLI treat its working directory as
 * a trusted workspace", independent of Agent and installed version, plus the
 * per-CLI way of saying so (hosts.md, "Workspace trust").
 *
 * Trust is never inferred from what a process can read. It is granted only to
 * a directory this Host itself prepared or verified for the Run's explicit
 * execution-workspace grant: a writable execution workspace (new or resumed
 * worktree, integration resolution), a verified read-only review of one, or a
 * Task worktree. A plain Location, a managed workspace, a Run-scoped scratch
 * directory, attachments, probes and login commands get none.
 */
export type WorkspaceTrustSource = "execution_workspace" | "execution_workspace_review" | "task_worktree";

export interface WorkspaceTrustGrant {
  source: WorkspaceTrustSource;
  /** Physical root of the prepared worktree. */
  root: string;
  /** Physical cwd the CLI will resolve and check. */
  cwd: string;
  /** The cwd as given: the process is spawned in it and the ACP session names it. */
  launchCwd: string;
}

const within = (path: string, root: string) => path === root || path.startsWith(root + sep);

/**
 * The grant for `cwd`, or null. Both paths are resolved physically, so a
 * symlinked subdirectory that leaves the prepared root earns no trust — the
 * CLI resolves the same way before checking.
 */
export async function grantWorkspaceTrust(input: { source: WorkspaceTrustSource | null; root: string | null | undefined; cwd: string }): Promise<WorkspaceTrustGrant | null> {
  if (!input.source || !input.root) return null;
  const [root, cwd] = await Promise.all([realpath(input.root), realpath(input.cwd)]).catch(() => [null, null]);
  if (!root || !cwd || !within(cwd, root)) return null;
  return { source: input.source, root, cwd, launchCwd: input.cwd };
}

/**
 * Cursor's own encoding of a workspace path into its `projects/` entry
 * (2026.12.15, `utils/dist/workspace-paths.js`): every non-alphanumeric run
 * becomes one `-`, trimmed at both ends.
 */
export const cursorProjectKey = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Whether the walk from the Host's state root to the marker cannot be
 * redirected. Every `held` component (the levels from `configDir()` down to
 * the profile, e.g. `agents/<agent>/profiles/<kind>/<container>/…` or
 * `runs/<run>/profile/…`) must exist as a real directory. Below the profile an
 * existing component must be a real directory, or (for the marker only) a
 * single-link regular file; a missing one ends the walk safely — the CLI
 * creates it fresh inside a real directory. Anything else (a symlink,
 * dangling or not, a hard link, a socket) could redirect the write and earns
 * nothing.
 */
async function safeChain(anchor: string, held: readonly string[], parts: readonly string[], leaf: boolean): Promise<boolean> {
  let path = anchor;
  for (const [index, part] of [...held, ...parts].entries()) {
    path = join(path, part);
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : undefined);
    if (stat === undefined) return false;
    if (stat === null) return index >= held.length;
    const last = leaf && index === held.length + parts.length - 1;
    if (last ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) return false;
  }
  return true;
}

/** `value` as a lexical absolute path strictly inside `base`, split below it; null otherwise. */
function below(value: string | undefined, base: string): string[] | null {
  // The CLI keeps the raw value only when it is not blank; blank falls back
  // to HOME, which is a shared login home, never this profile.
  if (!value?.trim() || !isAbsolute(value)) return null;
  const rel = relative(base, normalize(value));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep);
}

interface WorkspaceTrustAdapter {
  /** The flag that trusts the launch directory. */
  flag: string;
  /** Executable names of the CLI itself, and its exact ACP server argv. */
  commands: readonly string[];
  argv: readonly string[];
  /** Whether every place the flag persists stays inside this Run's Agent profile. */
  persistsInside(input: { env: Readonly<Record<string, string | undefined>>; anchor: string; held: readonly string[]; profile: string; cwd: string }): Promise<boolean>;
}

/**
 * CLIs whose non-interactive session refuses an untrusted workspace. Cursor
 * 2026.12.15 checks the ACP `session/new` cwd (resolved physically) against
 * the workspace trusted by `--trust`, and records, for each workspace root
 * (the launch cwd, `--workspace`, every `--add-dir`), a marker at
 * `$CURSOR_DATA_DIR/projects/<key>/.workspace-trusted` — falling back to
 * `~/.cursor` when unset — that by its own rule also covers subdirectories.
 * Settings live under `CURSOR_CONFIG_DIR`. So the flag is added only to the
 * bare `cursor-agent acp` server, whose sole root is the launch cwd, and only
 * when both directories resolve inside this Run's profile with nothing on the
 * path from the Host state root to the marker able to redirect the write.
 * 2026.12.10 accepts the flag and ignores it without `--worktree`. Other
 * CLIs have no such check.
 */
const ADAPTERS: Readonly<Record<string, WorkspaceTrustAdapter>> = {
  acp_cursor: {
    flag: "--trust",
    commands: ["cursor-agent", "agent"],
    argv: ["acp"],
    async persistsInside({ env, anchor, held, profile, cwd }) {
      const data = below(env.CURSOR_DATA_DIR, profile);
      const config = below(env.CURSOR_CONFIG_DIR, profile);
      const key = cursorProjectKey(cwd);
      if (!data || !config || !key) return false;
      return await safeChain(anchor, held, config, false)
        && await safeChain(anchor, held, [...data, "projects", key, ".workspace-trusted"], true);
    },
  },
};

/**
 * The launch arguments with the runtime's trust flag added once, or
 * unchanged. Only a confirmed final argv gets it: any other command, extra
 * root or option, and any doubt about where it persists, adds nothing.
 */
export async function workspaceTrustArgs(input: {
  runtimeKey: string | null | undefined;
  /** The executable actually spawned. */
  command: string;
  args: readonly string[];
  grant: WorkspaceTrustGrant | null;
  /** The cwd the process is actually spawned in. */
  cwd: string;
  /** The environment the CLI starts with. */
  env: Readonly<Record<string, string | undefined>>;
  profileDir: string | null;
}): Promise<string[]> {
  const unchanged = [...input.args];
  // Own keys only: an unknown key such as `constructor` is no adapter.
  const adapter = input.runtimeKey && Object.hasOwn(ADAPTERS, input.runtimeKey) ? ADAPTERS[input.runtimeKey] : undefined;
  if (!adapter || !input.grant || !input.profileDir) return unchanged;
  if (!adapter.commands.includes(basename(input.command))) return unchanged;
  if (input.args.length !== adapter.argv.length || adapter.argv.some((value, index) => input.args[index] !== value)) return unchanged;
  // A grant is for the directory it was resolved from, nothing else.
  if (input.cwd !== input.grant.launchCwd) return unchanged;
  // Anchored at the Host's own state root: the profile must sit strictly
  // under it, so no level above the profile is taken on trust either.
  const anchor = resolve(configDir());
  const profile = resolve(input.profileDir);
  const held = below(profile, anchor);
  if (!held) return unchanged;
  const persists = await adapter.persistsInside({ env: input.env, anchor, held, profile, cwd: input.grant.cwd }).catch(() => false);
  return persists ? [...unchanged, adapter.flag] : unchanged;
}
