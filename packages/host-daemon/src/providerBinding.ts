import { randomUUID } from "node:crypto";
import { link as link_, lstat, mkdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { isAntigravityLogin, linkAntigravityLogin } from "./antigravityLogin.js";
import type { ProviderBindingFrame } from "./execution.js";

/** Replaced with the absolute profile directory when files are written. */
export const PROFILE_ROOT_PLACEHOLDER = "{{RAINVER_RUN_PROFILE}}";

/**
 * Environment a run **bound to a ModelProvider** inherits from this machine.
 *
 * A run on the machine's own login goes through `clearStateRootEnv` instead:
 * B67's closing rule leaves it the machine's environment, and only its state
 * root moves.
 *
 * An allowlist, not a denylist, because B67 states the rule that way round:
 * backend selection comes only from what the control plane injects, so the
 * question is what a runtime legitimately needs from the machine — not which
 * of the machine's variables happen to be listed. A denylist would let
 * `CLAUDE_CODE_OAUTH_TOKEN`, `XDG_DATA_HOME` and `NODE_OPTIONS` through, each
 * of which redirects a run somewhere the control plane did not choose.
 *
 * On a **trusted** host, a run on the machine's own login does **not** come
 * through here; it keeps the machine's environment minus the state-root
 * variables above, which is what B67's closing rule says and what leaves a
 * paired machine's git and ssh configuration reachable. On a **strict** host
 * that exemption does not apply: `planStrictLaunch` filters every run's
 * environment through this same allowlist, bound or not, because the container
 * is nobody's machine.
 */
const ALLOWED_AMBIENT_KEYS = new Set([
  "PATH",
  "TERM",
  "SHELL",
  "LANG",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "USERNAME",
  "LOGNAME",
  // Selects no backend, and without it an agent that pushes inside the
  // workspace fails on a bound run for reasons unrelated to the binding.
  "SSH_AUTH_SOCK",
  // Windows needs these to resolve anything at all.
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
]);

/**
 * What a run on this machine's **own** login drops from the machine's
 * environment. Everything else it keeps — B67's closing rule, and what leaves
 * `~/.gitconfig`, `~/.ssh/config`, the proxy variables and the language
 * toolchains reaching a Task run on a paired machine.
 *
 * Two closed sets, for two different reasons, and neither is the B67 question
 * (B67 is about a *bound* run, where a denylist is explicitly not a sufficient
 * reading — this run has no binding to protect):
 *
 * - **State roots.** A variable that would move a runtime's sessions and
 *   auto-memory back out of the profile it was just given. The profile
 *   supplies `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and the XDG roots itself, so
 *   these are covered by the vendor prefixes below plus `XDG_*`.
 * - **Credentials the machine has lying around.** This run spends the owner's
 *   *subscription*, linked into the profile. An
 *   ambient `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` would be
 *   preferred by the runtime over that login and bill an API account instead —
 *   B67's second named failure, "a subscription login converted into API
 *   billing by a leftover key". None of these is anything git, ssh or a toolchain
 *   needs, so dropping them costs nothing this rule is protecting.
 */
const ALL_VENDOR_CREDENTIAL_PREFIXES = [
  "MINIMAX_", "MAVIS_", "__MAVIS_", "MCODE_",
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "OPENAI_",
  "OPENCODE_",
  "GEMINI_",
  "GOOGLE_",
  "AGY_",
  "ANTIGRAVITY_",
  "RAINVER_ANTIGRAVITY_",
];

/**
 * Per **launched runtime**, not one list for all: only the variables the
 * runtime being started reads as a credential or a state root can hijack its
 * login or move its state, and dropping the rest takes real things away from
 * a Task run on a paired machine — `GOOGLE_APPLICATION_CREDENTIALS` and
 * `GOOGLE_CLOUD_PROJECT` are how gcloud and a GCS toolchain authenticate, and
 * Claude Code reads neither. OpenCode routes to whichever provider it finds a
 * key for, so for it every vendor prefix is a credential; Gemini CLI reads the
 * `GOOGLE_` family to choose between API-key and Vertex billing, so for it the
 * whole prefix is a backend choice. A runtime this daemon does not know keeps
 * the full list: over-dropping costs a tool, under-dropping bills an account.
 */
const HOST_LOGIN_DROPPED_PREFIXES_BY_RUNTIME: Record<string, readonly string[]> = {
  claude_code: ["ANTHROPIC_", "CLAUDE_"],
  codex_cli: ["OPENAI_", "CODEX_"],
  gemini_cli: ["GEMINI_", "GOOGLE_"],
  acp_antigravity_acp: ["GEMINI_", "GOOGLE_", "AGY_", "ANTIGRAVITY_", "RAINVER_ANTIGRAVITY_"],
  opencode: ALL_VENDOR_CREDENTIAL_PREFIXES,
};

/**
 * The XDG **roots** by name, not the whole `XDG_` prefix. `XDG_RUNTIME_DIR` is
 * how a git credential helper reaches the keyring and how rootless podman
 * finds its socket. Do not drop it. A Task run that pushes or builds would
 * break, the same way moving `HOME` breaks them.
 */
const HOST_LOGIN_DROPPED_KEYS = new Set([
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
]);

export function clearStateRootEnv(ambient: NodeJS.ProcessEnv, runtimeKey: string): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(clearVendorCredentialEnv(ambient, runtimeKey))) {
    if (HOST_LOGIN_DROPPED_KEYS.has(key.toUpperCase())) continue;
    kept[key] = value;
  }
  return kept;
}

/**
 * The credential half alone: the machine's environment minus the vendor keys
 * the launched runtime would prefer over its own login. For a runtime whose
 * state root cannot move — a registry agent, logged in inside its managed
 * tree — this is all an unbound run drops; its `HOME` and the XDG roots stay
 * exactly as they were at login, because that is where its login state is.
 */
export function clearVendorCredentialEnv(ambient: NodeJS.ProcessEnv, runtimeKey: string): Record<string, string> {
  const prefixes = HOST_LOGIN_DROPPED_PREFIXES_BY_RUNTIME[runtimeKey] ?? ALL_VENDOR_CREDENTIAL_PREFIXES;
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(ambient)) {
    if (value === undefined) continue;
    if (prefixes.some((prefix) => key.toUpperCase().startsWith(prefix))) continue;
    kept[key] = value;
  }
  return kept;
}

/**
 * The environment for a daemon-side helper process — an adapter installer, a
 * version or capability probe, an ACP `session/list`.
 *
 * The machine's environment minus the vendor credentials, which is the same
 * rule a host-login Run takes: these run on the owner's machine and need its
 * PATH, its git and ssh configuration and its toolchain, but none of them has
 * any business picking up an `ANTHROPIC_API_KEY` that happens to be exported —
 * a probe that did would bill an account nobody asked it to, and an ACP
 * `session/list` that did would read sessions under a different identity than
 * the one the daemon is logged in as. One builder, shared by every helper.
 * Do not spread `process.env` at a call site.
 *
 * @param runtimeKey the runtime this helper serves, or `""` for one that
 * serves none (an installer), which drops every vendor prefix.
 */
export function helperProcessEnv(
  ambient: NodeJS.ProcessEnv,
  runtimeKey = "",
  options: { keepStateRoots?: boolean } = {},
): Record<string, string> {
  const cleared = clearVendorCredentialEnv(ambient, runtimeKey);
  if (!options.keepStateRoots) return cleared;
  // A helper that reads the machine's *own* history needs to be pointed at
  // where that history is. The prefixes above are credential prefixes, but a
  // vendor puts its state root under the same one — `CLAUDE_CONFIG_DIR`,
  // `CODEX_HOME` — so clearing by prefix sends an ambient `session/list` to the
  // default location and it reports the machine as having no history at all.
  // Do not drop those state roots.
  for (const key of VENDOR_STATE_ROOT_KEYS) {
    const value = ambient[key];
    if (value !== undefined) cleared[key] = value;
  }
  return cleared;
}

/**
 * Vendor variables that name *where state lives*, not a credential.
 *
 * Listed by name rather than matched by prefix, because that is the whole
 * distinction: `CLAUDE_CONFIG_DIR` and `CLAUDE_API_KEY` share a prefix and are
 * opposite kinds of thing.
 */
const VENDOR_STATE_ROOT_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "OPENCODE_CONFIG",
  "MINIMAX_DATA_DIR", "MAVIS_DATA_DIR",
  "GEMINI_CONFIG_DIR",
  "RAINVER_ANTIGRAVITY_STATE_DIR",
] as const;

export function filterAmbientEnv(ambient: NodeJS.ProcessEnv): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(ambient)) {
    if (value === undefined) continue;
    // Windows reports its own casing (`Path`, `SystemRoot`, `ComSpec`), so an
    // exact-match allowlist would strip a bound run's PATH there and it would
    // not spawn at all. The key is preserved as the OS spells it.
    const canonical = key.toUpperCase();
    if (ALLOWED_AMBIENT_KEYS.has(canonical) || canonical.startsWith("LC_")) safe[key] = value;
  }
  return safe;
}

/**
 * Writes the profile the control plane specified and returns the environment
 * pointing at it. For an unbound run there is nothing to write but the login
 * link — the frame carries no files and no literal environment.
 *
 * The daemon writes the bytes it was handed and reports the paths as
 * environment. It does not interpret Codex TOML or OpenCode JSON. Do not
 * add that parsing here.
 *
 * The directory is reused across runs and is never deleted: it holds the
 * runtime's conversation state, which the next turn resumes. Only the files
 * named in the frame are (re)written, because each run's lease token differs.
 *
 * Two consequences worth stating rather than discovering:
 *
 * - A written config outlives its run, carrying that run's lease token. The
 *   token is revoked when the run ends, so what remains on disk is a dead
 *   credential in a 0700 directory on the user's own machine. The provider's
 *   real API key is never here — it stays inside the server process.
 * - Two runs of the same Agent, in the same container, on the same runtime and
 *   backend share this directory, so the second to start rewrites the first's
 *   config. Both name the same upstream, so a run can only end up using a
 *   *sibling* run's lease; usage then attributes to that run rather than to
 *   itself. Two Agents, or one Agent in two Rooms, do not share it.
 */
export async function materializeProviderBinding(
  binding: ProviderBindingFrame,
  profileRoot: string,
  loginHome: string | null,
  log: (line: string) => void = () => {},
  /** This copy keeps its login inside its state store (`embeddedLogin.ts`): nothing is linked. */
  loginEmbedded = false,
): Promise<Record<string, string>> {
  const root = resolve(profileRoot);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const login = binding.login_link;
  if (login && binding.credential_source !== "host_login") {
    throw new Error("A provider-bound runtime must not use the Host's login credential");
  }
  if (login?.path_bound_login) throw new Error("A path-bound login requires an isolated mount");
  if (login && loginEmbedded) {
    const file = join(login.home_subdir, login.credential_file);
    await withholdLegacyCredential(
      resolveInsideProfile(root, file),
      loginHome ? resolveInsideProfile(resolve(loginHome), file) : null,
      log,
    );
  } else if (login && isAntigravityLogin(login)) {
    if (loginHome) await linkAntigravityLogin(root, resolve(loginHome), linkOrHardLink, log);
  } else if (login && !login.shared_credential_env) await linkLoginCredential(root, login, loginHome, log);

  for (const file of binding.files) {
    const target = resolveInsideProfile(root, file.relative_path);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    // A config that must name an absolute path inside the profile (Codex's
    // model catalog) can only be completed here, where the path is known.
    // On Windows that path contains backslashes, which a TOML basic string
    // reads as escapes — so it is encoded for the file it lands in.
    const substitution = file.escape === "toml_basic_string" ? tomlBasicStringBody(root) : root;
    const contents = file.contents.split(PROFILE_ROOT_PLACEHOLDER).join(substitution);
    await writeFile(target, contents, { encoding: "utf8", mode: 0o600 });
  }
  const env: Record<string, string> = { ...binding.env };
  for (const [key, relative] of Object.entries(binding.profile_env)) {
    env[key] = relative === "." ? root : resolveInsideProfile(root, relative);
  }
  if (login?.shared_credential_env && !loginEmbedded) {
    if (!loginHome) throw new Error("Cannot locate this installation's shared login home");
    const storage = resolveInsideProfile(resolve(loginHome), login.home_subdir);
    resolveInsideProfile(storage, login.credential_file);
    // Let the vendor own one credential store and its refresh locks. Linking
    // only the file forks the login when an atomic write replaces the link;
    // promoting the newest file can then spread a cleared invalid-grant stub.
    // Old profile credentials are deliberately untouched and never promoted.
    env[login.shared_credential_env] = storage;
  }
  return env;
}

/**
 * Points this profile at the one login this installation has.
 *
 * A **link**, never a copy and never a token in the environment. Passing the
 * credential through `CLAUDE_CODE_OAUTH_TOKEN` or its equivalents would mean
 * something read a credential and injected it into a subprocess, which is the
 * shape ADR 0008 forbids; copying it would mean this daemon held the bytes.
 * With a link the CLI opens its own file and nothing here ever reads it — the
 * only calls made are `symlink`/`link` and a `lstat` to see whether a link is
 * already in place.
 *
 * A symlink first, a hard link as the fallback: Windows refuses `symlink`
 * without Developer Mode or elevation, and `link` needs neither on the same
 * volume. Both share the file rather than duplicating it, which is what makes
 * one login serve every profile on the machine.
 *
 * Missing login file → no link, and the first dispatch surfaces the runtime's
 * own login prompt. That is the intended behavior, not an error to fail the
 * run with: a person who has not logged this runtime in should be told so by
 * the runtime. A link that *fails* is different and does throw — a headless
 * dispatch cannot answer a login prompt, so a profile silently left without a
 * credential fails the run with no reason anybody can act on.
 *
 * Claude Code refreshes an expired credential by temp-file rename — seen on
 * a paired host — which replaces this link with a private copy holding the
 * rotated token, while the login home keeps the one the refresh just spent.
 * Every other profile, and the next login link, then authenticates with a
 * dead credential and the person is asked to log in again, about once a day.
 * So a private copy newer than the login home's is **promoted**: renamed
 * back over the login home's file and linked from here again. A rename moves
 * the inode; nothing reads the bytes, which keeps ADR 0008's shape.
 */
async function linkLoginCredential(
  profileRoot: string,
  link: Extract<NonNullable<ProviderBindingFrame["login_link"]>, { credential_file: string }>,
  loginHome: string | null,
  log: (line: string) => void,
): Promise<void> {
  if (!loginHome) return;
  const source = resolveInsideProfile(resolve(loginHome), join(link.home_subdir, link.credential_file));
  const sourceInfo = await stat(source).catch(() => null);
  const target = resolveInsideProfile(profileRoot, join(link.home_subdir, link.credential_file));
  // `lstat`, not `existsSync`, which follows a link and would say "there" for
  // a dangling one left by a login home that has since been removed.
  const current = await lstat(target).catch(() => null);
  if (!sourceInfo) {
    // No login here yet. Not an error: the first dispatch surfaces the
    // runtime's own login prompt, which is who should be asking. What must
    // not stay is a symlink into a login home that no longer has one — the
    // runtime's own login would then write through it into a removed
    // directory and fail with ENOENT instead of logging in. A regular file is
    // a credential this profile holds itself and is left alone.
    if (current?.isSymbolicLink()) {
      await rm(target, { force: true });
      log(`profile ${profileRoot}: removed a login link whose login home has no credential`);
    }
    return;
  }
  if (current) {
    if (current.isSymbolicLink()) {
      // A symlink follows a re-login in the login home on its own — but only
      // while it still points at *this* login home. A profile first
      // materialized under `managed:<version>` links into that copy's tree,
      // and the profile key carries no installation, so the same directory is
      // reached again after the Agent is moved to `own` or the managed copy is
      // replaced. Then the link is either dangling or authenticating as the
      // wrong installation, and nothing else on the machine would repair it.
      const resolved = await stat(target).catch(() => null);
      if (resolved && resolved.ino === sourceInfo.ino && resolved.dev === sourceInfo.dev) return;
      await rm(target, { force: true });
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await linkOrHardLink(source, target);
      return;
    }
    // A regular file is either the Windows hard-link fallback or a credential
    // the runtime wrote here itself by refreshing. Both look the same on disk
    // once a temp-file rename has dropped the shared inode's link count, so
    // inode identity cannot tell them apart — but recency can, and it answers
    // the question that actually matters: which of the two credentials is
    // current. A login home re-authenticated after this file was linked is
    // newer and this profile must follow it, or it stays pinned to an
    // orphaned inode silently and forever. A profile that refreshed itself
    // later is newer and must be left alone, or the relink would undo it.
    if (sourceInfo.mtimeMs <= current.mtimeMs) {
      // A hard link to the same inode is the Windows fallback: nothing to do.
      if (current.ino === sourceInfo.ino && current.dev === sourceInfo.dev) return;
      // A private copy newer than the login home: the runtime refreshed its
      // token here by temp-file rename, and the login home now holds the
      // spent one. Move the fresh credential back where every profile links
      // from, then link this profile to it like the rest. The rename is
      // atomic and replaces the stale file in place.
      try {
        await rename(target, source);
      } catch (error) {
        // Another filesystem (EXDEV) or a login home this daemon cannot
        // write: the profile keeps what it has, and the divergence is said
        // so an operator can tell which profile stopped sharing the login.
        log(`profile ${profileRoot}: keeps its own ${link.credential_file}, newer than the login home's, and could not hand it back (${error instanceof Error ? error.message : String(error)}); it no longer shares that login`);
        return;
      }
      log(`profile ${profileRoot}: handed its refreshed ${link.credential_file} back to the login home and shares that login again`);
    } else {
      await rm(target, { force: true });
    }
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await linkOrHardLink(source, target);
}

/**
 * Takes a credential file an older version of the CLI used out of the way
 * before a version that embeds its login starts. That version imports the file
 * into a new store, and the imported account would stay there after the person
 * logged out. Removes only what this daemon put there (a symlink, or the hard
 * link Windows falls back to). A private file may hold the only live refresh
 * token, so it is kept under a name of its own: going back to the older version
 * and upgrading again sets another one aside, and `rename` replaces silently.
 */
async function withholdLegacyCredential(
  target: string,
  source: string | null,
  log: (line: string) => void,
): Promise<void> {
  // `bigint`: an NTFS file id does not fit a double, and two ids that round to
  // the same number would have this delete a private credential.
  const current = await lstat(target, { bigint: true }).catch(() => null);
  if (!current) return;
  const original = source ? await stat(source, { bigint: true }).catch(() => null) : null;
  if (current.isSymbolicLink() || (original && original.ino === current.ino && original.dev === current.dev)) {
    await rm(target, { force: true });
    log(`${target}: removed the login link; this CLI version would import the login into the Agent's own store`);
    return;
  }
  const kept = `${target}.rainver-withheld-${randomUUID()}`;
  await rename(target, kept);
  log(`${target}: set aside as ${basename(kept)}; this CLI version would import it into the Agent's own store`);
}

/**
 * Windows without Developer Mode refuses `symlink`; `link` needs neither that
 * nor elevation on the same volume. A failure is reported rather than
 * swallowed: a headless dispatch cannot answer a login prompt, so a profile
 * with no credential fails the run anyway — with a reason nobody can act on
 * unless it is said here.
 */
async function linkOrHardLink(source: string, target: string): Promise<void> {
  try {
    await symlink(source, target);
  } catch {
    await link_(source, target);
  }
}

/** The inside of a TOML basic string: escapes only, no surrounding quotes. */
function tomlBasicStringBody(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

/**
 * The frame comes from the control plane, but this daemon runs unsandboxed on
 * a machine the user owns, so a path that escapes the profile would write
 * anywhere. Refuse rather than trust the sender. Used for the login home too,
 * where the same reasoning applies to `home_subdir`.
 */
function resolveInsideProfile(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) {
    throw new Error(`Provider binding file path must be relative: ${relativePath}`);
  }
  const target = resolve(root, normalize(relativePath));
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`Provider binding file path escapes the run profile: ${relativePath}`);
  }
  return target;
}

/**
 * Removes the directories of runs that are not running here any more.
 *
 * A run directory holds this run's outputs and its work surface — the Skill
 * it was given, and the tool token that surface carries. Do not put the
 * provider profile in this directory. The profile directory is reused
 * across runs. The same run id never comes back, so nothing else removes
 * this one. A daemon killed mid-run would leave it forever.
 */
export async function sweepOrphanedRunDirectories(runsRoot: string, activeRunIds: Set<string>): Promise<number> {
  const { readdir } = await import("node:fs/promises");
  let removed = 0;
  let entries: string[];
  try {
    entries = await readdir(runsRoot);
  } catch {
    return 0;
  }
  for (const runId of entries) {
    if (activeRunIds.has(runId)) continue;
    try {
      // A previous attempt may have failed to move these files to recovery.
      // Keep its output directory even across daemon restarts, while removing
      // the transient work surface (including live credentials) around it.
      const dir = join(runsRoot, runId);
      const outputs = await readdir(join(dir, "outputs")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
        throw error;
      });
      if (outputs.length > 0) {
        for (const entry of await readdir(dir)) {
          if (entry !== "outputs") await rm(join(dir, entry), { recursive: true, force: true });
        }
        continue;
      }
      await rm(join(runsRoot, runId), { recursive: true, force: true });
      removed += 1;
    } catch {
      // A directory we cannot remove is worth neither crashing nor retrying.
    }
  }
  return removed;
}
