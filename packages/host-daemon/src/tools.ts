import { ANTIGRAVITY_ACCOUNT_ENV, ANTIGRAVITY_RUNTIME, antigravityLoggedIn, isAntigravityLogin } from "./antigravityLogin.js";
import { hasPathBoundLogin } from "./pathBoundLogin.js";
import { isOwnCliUpdateRuntimeKey, type HostEgressTransport, type HostServerFrameOf, type RuntimeDistribution, type RuntimeLoginSpec, type RuntimeStateBoundary, type RuntimeAccount } from "@rainver/protocol";
import { helperProcessEnv } from "./providerBinding.js";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, rename, stat, writeFile } from "node:fs/promises";
import { arch, homedir, platform } from "node:os";
import { join, parse, resolve } from "node:path";
import { configDir } from "./config.js";
import { probeAcpHealth } from "./acpProbe.js";
import { downloadRuntimeArtifact, type RuntimeArtifactDownloadDependencies } from "./toolDownload.js";
import { extractZip } from "./zipExtract.js";
import { prepareClaudeAcp } from "./acpAdapterCompatibility.js";
import { baseInstallation, installationAccountId, isOwnInstallation } from "@rainver/protocol";
import { nativeAccount, requireNativeAccount } from "./nativeAccounts.js";
import { claudeLoginStatus, claudeLoginStorage } from "./claudeLogin.js";

/**
 * Agents from the ACP registry that the control plane asked this daemon to
 * install. Each lives under `<config dir>/tools/<id>/<version>/` — never on
 * PATH, never in the machine's own package managers' global trees — and is
 * launched by the absolute path its manifest records. Versions are pinned by
 * the server; the daemon reports what it has and installs what it is told.
 *
 * This is the one exception to "the daemon runs what the machine already
 * has" (ADR 0016 section 7): the machine's own claude/codex/opencode logins
 * stay untouched, and a registry agent is only ever the control plane's
 * choice, at the control plane's version, in a directory it can remove.
 */

/** `managed:<version>` — an installation id, as opposed to `own`. */
const MANAGED_PREFIX = "managed:";
export const OWN_INSTALLATION = "own";

/** The wire contract's CLI login command (the spec's `credentials.login`); the server's adapter spec is the source. */
export type ToolLoginSpec = RuntimeLoginSpec;
/** Where a runtime keeps its state and credential (the spec's `credentials.state`); what a login is recognised by. */
export type ToolStateBoundary = RuntimeStateBoundary;
export interface ToolManifest {
  runtime_key: string;
  version: string;
  /** Version reported by the selected native CLI. */
  runtime_version: string | null;
  health_check_protocol?: "acp" | null;
  previous_cli?: { executable: string | null; version: string | null };
  /** How to launch: the command, resolved to an absolute path where one exists. */
  command: string;
  args: string[];
  /** Prefix already present in args. Use alone for native subcommands such as login. */
  entry_args?: string[];
  env: Record<string, string>;
  /** Stable managed HOME for this runtime, separate from binaries and the machine's own CLI. */
  home: string;
  /** The login command inside this tree, rendered; null when the runtime declares none. */
  login_command: string[] | null;
  login: ToolLoginSpec | null;
  installed_at: string;
  install_command_id?: string;
}

type ToolDistribution = RuntimeDistribution;
/** The wire's `install_tool` frame, minus its type tag; nothing is rebuilt from it. */
type InstallToolFrame = Omit<HostServerFrameOf<"install_tool">, "type">;
type UninstallToolFrame = Omit<HostServerFrameOf<"uninstall_tool">, "type">;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function toolsDir(): string {
  return join(configDir(), "tools");
}

/** Persistent vendor-owned data for one managed runtime, outside versioned binaries. */
export function managedToolHome(runtimeKey: string): string {
  if (!SAFE_SEGMENT.test(runtimeKey)) throw new Error(`Unusable runtime key: ${runtimeKey}`);
  return join(configDir(), "managed-state", runtimeKey, "home");
}

/** The version a managed id names, with or without an account; null for `own` and anything malformed. */
export function managedVersion(installation: string): string | null {
  installation = baseInstallation(installation);
  if (!installation.startsWith(MANAGED_PREFIX)) return null;
  const version = installation.slice(MANAGED_PREFIX.length);
  return SAFE_SEGMENT.test(version) ? version : null;
}

export function managedInstallationId(version: string): string {
  return `${MANAGED_PREFIX}${version}`;
}

function toolDir(runtimeKey: string, version: string): string {
  if (!SAFE_SEGMENT.test(runtimeKey) || !SAFE_SEGMENT.test(version)) throw new Error(`Unusable runtime key or version: ${runtimeKey}@${version}`);
  return join(toolsDir(), runtimeKey, version);
}

/** The versioned executable tree for a managed installation; its stable HOME lives elsewhere. */
export function managedToolTree(runtimeKey: string, installation: string): string | null {
  const version = managedVersion(installation);
  if (!version || !SAFE_SEGMENT.test(runtimeKey)) return null;
  return toolDir(runtimeKey, version);
}

function manifestPath(runtimeKey: string, version: string): string {
  return join(toolDir(runtimeKey, version), "manifest.json");
}

/**
 * Synchronous because launch resolution is; a manifest is one small file.
 *
 * An added account's id answers with its copy's program and the account's own
 * `home`, or null when this Host does not hold that account — never with the
 * copy's own login home.
 */
export function readToolManifestSync(runtimeKey: string, installation: string): ToolManifest | null {
  const version = managedVersion(installation);
  if (!version || !SAFE_SEGMENT.test(runtimeKey)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath(runtimeKey, version), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    // A manifest must declare the same runtime key as the runtime-keyed path
    // it was opened under; anything else is an unreadable installation, which
    // callers treat as "no managed copy" rather than guessing at its identity.
    if (
      record.runtime_key !== runtimeKey
      || typeof record.command !== "string"
      || !Array.isArray(record.args)
      || typeof record.home !== "string"
    ) return null;
    const manifest = record as unknown as ToolManifest;
    if (!installationAccountId(installation)) return manifest;
    const account = nativeAccount(runtimeKey, installation);
    return account ? { ...manifest, env: { ...manifest.env, ...accountProcessEnv(runtimeKey) }, home: account.home } : null;
  } catch {
    return null;
  }
}

/** What every process acting for an added account of this runtime gets beside its HOME, so the login stays in that HOME. */
export function accountProcessEnv(runtimeKey: string): Readonly<Record<string, string>> {
  return runtimeKey === ANTIGRAVITY_RUNTIME ? ANTIGRAVITY_ACCOUNT_ENV : {};
}

/** The HOME one installation signs in from: the machine's, a managed copy's, or an added account's. Throws when it is not here. */
export function installationHome(runtimeKey: string, installation: string): string {
  if (isOwnInstallation(installation)) {
    return installationAccountId(installation) ? requireNativeAccount(runtimeKey, installation).home : homedir();
  }
  if (installationAccountId(installation)) requireNativeAccount(runtimeKey, installation);
  const manifest = readToolManifestSync(runtimeKey, installation);
  if (!manifest) throw new Error(`This daemon does not have ${runtimeKey} ${installation} installed.`);
  return manifest.home;
}

/**
 * The *current* managed copy of each runtime — one per runtime key (ADR 0016 §9).
 *
 * A version kept behind the current one is a rollback target, not a second
 * installation. Do not report it: the host card would show two copies of one
 * Agent, each with its own login.
 */
export async function installedTools(): Promise<Map<string, ToolManifest[]>> {
  const result = new Map<string, ToolManifest[]>();
  let runtimeKeys: string[];
  try {
    runtimeKeys = await readdir(toolsDir());
  } catch {
    return result;
  }
  for (const runtimeKey of runtimeKeys) {
    const current = managedVersionsFor(runtimeKey)[0];
    if (current) result.set(runtimeKey, [current]);
  }
  return result;
}

/** The login command inside a managed tree, rendered from the spec's template. */
/** A spec's managed command form with its placeholders filled for this tree and daemon. */
export function renderManagedCommand(tree: string, parts: string[] | undefined): string[] | null {
  if (!parts) return null;
  return parts.map((part) => part
    .split("{tree}").join(tree)
    .split("{node}").join(process.execPath)
    .split("{platform}").join(platformKey())
    .split("{node_platform}").join(`${process.platform}-${process.arch}`));
}

export function renderManagedLoginCommand(tree: string, login: ToolLoginSpec | null): string[] | null {
  return renderManagedCommand(tree, login?.managed_command);
}

export function managedNativeExecutable(manifest: ToolManifest): string | null {
  if (!isOwnCliUpdateRuntimeKey(manifest.runtime_key)) return null;
  const override = manifest.env[manifest.runtime_key === "codex_cli" ? "CODEX_PATH" : "CLAUDE_CODE_EXECUTABLE"];
  if (override) return override;
  const count = (manifest.login?.command.length ?? 0) - 1;
  if (count < 0 || !manifest.login_command) return null;
  const prefix = manifest.login_command.slice(0, manifest.login_command.length - count);
  return prefix.length === 2 ? prefix[1]! : prefix.length === 1 ? prefix[0]! : null;
}

export function managedNativeCommand(manifest: ToolManifest, command: string[] | undefined): string[] | null {
  const executable = manifest.runtime_key === "codex_cli" ? manifest.env.CODEX_PATH
    : manifest.runtime_key === "claude_code" ? manifest.env.CLAUDE_CODE_EXECUTABLE : null;
  return executable && command?.length ? [executable, ...command.slice(1)] : null;
}

/** Where a login sits under its home: all of a state boundary, or a launch frame's `login_link`, that a status check needs. */
type LoginLocation = Pick<ToolStateBoundary, "home_subdir" | "credential_file"> & { path_bound_login?: undefined }
  | { path_bound_login: NonNullable<ToolStateBoundary["path_bound_login"]> };

/** Passive login status for the selected runtime's credential store. */
export async function loggedIn(runtimeKey: string, home: string, state: ToolStateBoundary | LoginLocation | null | undefined): Promise<boolean | null> {
  if (!state) return null;
  if (state.path_bound_login) return hasPathBoundLogin(runtimeKey, home, state.path_bound_login);
  if (isAntigravityLogin(state)) return antigravityLoggedIn(home);
  const claudeStorage = runtimeKey === "claude_code" ? claudeLoginStorage(home, state) : null;
  if (claudeStorage) return claudeLoginStatus(claudeStorage);
  try {
    await stat(join(home, state.home_subdir, state.credential_file));
    return true;
  } catch (error) {
    // Only a file that is not there means signed out; one this daemon may not look at leaves it unconfirmed.
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

/**
 * The accounts a multi-account CLI holds in this HOME — provider ids and
 * credential kinds only. Undefined for a CLI whose spec declares no
 * accounts format (single-account CLIs), an empty list when the file is
 * missing or unreadable. Secrets are never read past the `type` field.
 */
export function heldAccounts(home: string, state: ToolStateBoundary | null | undefined): RuntimeAccount[] | undefined {
  if (!state?.accounts_format) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(home, state.home_subdir, state.credential_file), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    return Object.entries(parsed as Record<string, unknown>).flatMap(([id, value]): RuntimeAccount[] => {
      const kind = value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string"
        ? (value as { type: string }).type
        : "unknown";
      return id ? [{ id, kind }] : [];
    });
  } catch {
    return [];
  }
}

export async function uninstallTool(frame: UninstallToolFrame): Promise<boolean> {
  const dir = toolDir(frame.runtime_key, frame.version);
  if (!existsSync(manifestPath(frame.runtime_key, frame.version))) return false;
  await rm(dir, { recursive: true, force: true });
  return true;
}

/**
 * Every managed version of one runtime on this machine, newest install first.
 *
 * The current copy is the newest; at most one older copy is kept behind it, as
 * the one-step rollback target (ADR 0016 §9). Older than that is
 * deleted on the next install. User state is kept outside those directories.
 */
export function managedVersionsFor(runtimeKey: string): ToolManifest[] {
  if (!SAFE_SEGMENT.test(runtimeKey)) return [];
  let versions: string[];
  try {
    versions = readdirSync(join(toolsDir(), runtimeKey));
  } catch {
    return [];
  }
  return versions
    .flatMap((directory) => {
      const manifest = readToolManifestSync(runtimeKey, managedInstallationId(directory));
      // Staged and backed-up trees are not installed copies. Unknown times sort last.
      return manifest && manifest.version === directory
        ? [{ ...manifest, installed_at: typeof manifest.installed_at === "string" ? manifest.installed_at : "" }]
        : [];
    })
    .sort((a, b) => b.installed_at.localeCompare(a.installed_at));
}

/** The version an upgrade of this runtime could be undone to, or null when there is none. */
export function rollbackTargetFor(runtimeKey: string): ToolManifest | null {
  return managedVersionsFor(runtimeKey)[1] ?? null;
}

/**
 * Undoes the last upgrade by deleting the current copy, promoting the one
 * kept behind it.
 *
 * Only binaries roll back: the latest login, native history and configuration
 * remain in the runtime's stable HOME.
 */
export async function rollbackTool(runtimeKey: string): Promise<ToolManifest | null> {
  if (isOwnCliUpdateRuntimeKey(runtimeKey)) throw new Error("Use the native CLI rollback operation");
  const versions = managedVersionsFor(runtimeKey);
  const [current, previous] = versions;
  if (!current || !previous) return null;
  await rm(toolDir(runtimeKey, current.version), { recursive: true, force: true });
  return previous;
}

/**
 * Installs into a staging directory and renames it into place, so a
 * half-finished install never reads as an installed tool (a uv tool, which
 * cannot be moved, is installed in place instead). Re-installing an existing
 * version replaces it.
 */
export async function installTool(
  frame: InstallToolFrame,
  log: (line: string) => void,
  downloadDependencies?: RuntimeArtifactDownloadDependencies,
  commandId?: string,
): Promise<ToolManifest> {
  const finalDir = toolDir(frame.runtime_key, frame.version);
  const home = managedToolHome(frame.runtime_key);
  // uv writes absolute paths into what it installs (the entry-point symlink,
  // each script's interpreter line), so a uv tool stops working once its
  // directory is renamed. It is installed where it will run instead; a copy
  // of the same version already there is moved aside and put back on failure.
  // Readers still never see it half-done: a version without its manifest is
  // not installed, and the manifest is written last.
  const inPlace = frame.distribution.kind === "uvx";
  const stagingDir = inPlace ? finalDir : `${finalDir}.installing`;
  const asideDir = inPlace ? `${finalDir}.replaced` : null;
  let movedAside = false;
  let stagingStarted = false;
  let manifest: ToolManifest;
  try {
    if (asideDir) {
      await rm(asideDir, { recursive: true, force: true });
      await rename(finalDir, asideDir).then(() => { movedAside = true; }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    stagingStarted = true;
    await rm(stagingDir, { recursive: true, force: true });
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    const launch = await materializeRuntimeDistribution(frame.distribution, stagingDir, log, downloadDependencies, frame.egress_transport ?? { mode: "direct" });
    // User data is outside the version directory, so replacing or pruning
    // binaries cannot remove login, native history, settings, or Skills.
    await mkdir(home, { recursive: true, mode: 0o700 });
    const runtimeVersion = await probeManagedRuntimeVersion(
      stagingDir,
      frame.runtime_version_command,
      home,
      launch.env,
    );
    if (frame.health_check_protocol === "acp") {
      const healthy = await probeAcpHealth(
        launch.command,
        launch.args,
        { ...launch.env, ...managedHomeEnvironment(home) },
        stagingDir,
      );
      if (!healthy) throw new Error("The managed runtime failed its ACP initialize health check; the previous installation remains active.");
    }
    manifest = {
      runtime_key: frame.runtime_key,
      version: frame.version,
      runtime_version: runtimeVersion,
      health_check_protocol: frame.health_check_protocol ?? null,
      ...launch,
      home,
      login_command: renderManagedLoginCommand(stagingDir, frame.login),
      login: frame.login,
      installed_at: new Date().toISOString(),
      ...(commandId ? { install_command_id: commandId } : {}),
    };
    // The launch was resolved against the staging path; rewrite every
    // string of it against the final one.
    const relocate = (value: string) => value.split(stagingDir).join(finalDir);
    manifest.command = relocate(manifest.command);
    manifest.args = manifest.args.map(relocate);
    manifest.entry_args = manifest.entry_args?.map(relocate);
    manifest.env = Object.fromEntries(Object.entries(manifest.env).map(([key, value]) => [key, relocate(value)]));
    manifest.home = relocate(manifest.home);
    manifest.login_command = manifest.login_command?.map(relocate) ?? null;
    await writeFile(join(stagingDir, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    if (!inPlace) {
      await rm(finalDir, { recursive: true, force: true });
      await rename(stagingDir, finalDir);
    }
  } catch (error) {
    if (stagingStarted) await rm(stagingDir, { recursive: true, force: true });
    if (asideDir && movedAside) {
      await rename(asideDir, finalDir).catch((restoreError: NodeJS.ErrnoException) => {
        if (restoreError.code !== "ENOENT") throw restoreError;
      });
    }
    throw error;
  }
  // The installed manifest is committed. Cleanup cannot turn a usable runtime
  // into a failed installation or delete it while trying to restore a backup.
  try {
    if (asideDir) await rm(asideDir, { recursive: true, force: true });
    // One current copy per runtime key, plus exactly one kept behind it so the
    // upgrade has something to be undone to (ADR 0016 §9). User state is outside
    // this tree.
    const keep = new Set([frame.version, ...managedVersionsFor(frame.runtime_key)
      .filter((manifest) => manifest.version !== frame.version)
      .slice(0, 1)
      .map((manifest) => manifest.version)]);
    for (const sibling of await readdir(join(toolsDir(), frame.runtime_key)).catch(() => [] as string[])) {
      if (!keep.has(sibling)) await rm(join(toolsDir(), frame.runtime_key, sibling), { recursive: true, force: true });
    }
  } catch (error) {
    log(`Runtime installed; old-version cleanup failed: ${String(error)}`);
  }
  return manifest;
}

/** Prove promotion by the same command, without reinstalling or touching the rollback copy. */
export async function confirmedManagedInstall(frame: InstallToolFrame, commandId: string): Promise<boolean> {
  const current = managedVersionsFor(frame.runtime_key)[0];
  if (!current || current.version !== frame.version || current.install_command_id !== commandId
    || current.health_check_protocol !== "acp") return false;
  const healthy = await probeAcpHealth(
    current.command, current.args,
    { ...current.env, ...managedHomeEnvironment(current.home) },
    toolDir(frame.runtime_key, frame.version),
  );
  const stillCurrent = managedVersionsFor(frame.runtime_key)[0];
  return healthy && stillCurrent?.version === frame.version && stillCurrent.install_command_id === commandId;
}

/** A version label is useful metadata, but failure to print it must not abort a valid install. */
function probeManagedRuntimeVersion(
  tree: string,
  commandTemplate: string[] | null | undefined,
  home: string,
  toolEnv: Record<string, string>,
  timeoutMs = 4_000,
): Promise<string | null> {
  const rendered = renderManagedCommand(tree, commandTemplate ?? undefined);
  if (!rendered?.[0]) return Promise.resolve(null);
  const [command, ...args] = rendered;
  return new Promise((resolvePromise) => {
    let settled = false;
    let output = "";
    const child = spawn(command, args, {
      cwd: tree,
      env: { ...helperProcessEnv(process.env), ...toolEnv, ...managedHomeEnvironment(home) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(value);
    };
    const collect = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-2_000); };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      const firstLine = output.trim().split("\n").find(Boolean)?.slice(0, 200) ?? null;
      finish(code === 0 ? firstLine : null);
    });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* already gone */ }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
  });
}

function managedHomeEnvironment(home: string): Record<string, string> {
  if (platform() !== "win32") return { HOME: home };
  const root = parse(home).root;
  if (root.length < 3) return { HOME: home, USERPROFILE: home };
  return {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: root.slice(0, 2),
    HOMEPATH: home.slice(2),
  };
}

export async function materializeRuntimeDistribution(
  distribution: ToolDistribution,
  dir: string,
  log: (line: string) => void,
  downloadDependencies?: RuntimeArtifactDownloadDependencies,
  transport: HostEgressTransport = { mode: "direct" },
): Promise<Pick<ToolManifest, "command" | "args" | "entry_args" | "env">> {
  if (distribution.kind === "npx") {
    // A pinned `npm install` into this directory, not `npx`: what runs is what
    // was installed, at the version the server named, and nothing is cached
    // anywhere the machine's own npx would later pick up.
    await run("npm", ["install", "--prefix", dir, "--no-audit", "--no-fund", "--no-package-lock", distribution.package], dir, log);
    const name = packageName(distribution.package);
    const packageRoot = join(dir, "node_modules", ...name.split("/"));
    if (name === "@agentclientprotocol/claude-agent-acp") prepareClaudeAcp(packageRoot);
    const bin = await packageBin(packageRoot);
    return { command: process.execPath, args: [bin, ...distribution.args], entry_args: [bin], env: distribution.env };
  }
  if (distribution.kind === "uvx") {
    const toolBin = join(dir, "bin");
    await run("uv", ["tool", "install", distribution.package], dir, log, { UV_TOOL_DIR: join(dir, "uv"), UV_TOOL_BIN_DIR: toolBin });
    const entries = await readdir(toolBin);
    const command = entries.find((entry) => entry === packageName(distribution.package)) ?? entries[0];
    if (!command) throw new Error(`uv installed ${distribution.package} but exposed no executable`);
    return { command: join(toolBin, command), args: distribution.args, entry_args: [], env: distribution.env };
  }
  if (distribution.kind !== "binary") throw new Error(`Unsupported distribution kind: ${String((distribution as { kind: unknown }).kind)}`);
  const key = platformKey();
  const target = distribution.platforms[key];
  if (!target) throw new Error(`No binary for this platform (${key}); available: ${Object.keys(distribution.platforms).join(", ")}`);
  const archive = join(dir, "archive");
  await downloadRuntimeArtifact(target.archive, archive, target.sha512 ?? target.sha256, log, downloadDependencies, transport, target.sha512 ? "sha512" : "sha256");
  const command = resolve(dir, target.cmd);
  if (!command.startsWith(`${dir}/`) && !command.startsWith(`${dir}\\`)) throw new Error(`Binary cmd escapes the tool directory: ${target.cmd}`);
  await extract(archive, target.archive, dir, log, target.cmd);
  await rm(archive, { force: true });
  if (!existsSync(command)) throw new Error(`Archive did not contain ${target.cmd}`);
  return { command, args: target.args, entry_args: [], env: target.env };
}

/** `@scope/name@1.2.3` → `@scope/name`; `name@1.2.3` → `name`. */
export function packageName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

async function packageBin(packageRoot: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { bin?: string | Record<string, string>; name?: string };
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin ? Object.values(manifest.bin)[0] : undefined;
  if (!bin) throw new Error(`${manifest.name ?? packageRoot} declares no bin entry`);
  return join(packageRoot, bin);
}

export function platformKey(): string {
  const os = platform() === "win32" ? "windows" : platform();
  const cpu = arch() === "x64" ? "x86_64" : arch() === "arm64" ? "aarch64" : arch();
  return `${os}-${cpu}`;
}

/** Unpacks a verified artifact by its URL suffix; shared with ordinary CLI tools. */
export async function extract(archive: string, url: string, dir: string, log: (line: string) => void, binaryName = "bin"): Promise<void> {
  if (/\.(tar\.gz|tgz|tar\.xz|tar\.bz2|tar)(\?.*)?$/i.test(url)) {
    await run("tar", ["-xf", archive, "-C", dir], dir, log);
    return;
  }
  if (/\.zip(\?.*)?$/i.test(url)) {
    // In process, not `unzip`: the registry publishes zips and a stock
    // Linux image does not ship the tool (see zipExtract.ts).
    log(`extracting ${archive} into ${dir}`);
    await extractZip(archive, dir);
    return;
  }
  // Not an archive: the download is the executable itself.
  await rename(archive, join(dir, binaryName));
}

function run(command: string, args: string[], cwd: string, log: (line: string) => void, env: Record<string, string> = {}): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    log(`${command} ${args.join(" ")}`);
    const child = spawn(command, args, { cwd, env: { ...helperProcessEnv(process.env), ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let tail = "";
    const collect = (chunk: Buffer) => {
      tail = (tail + chunk.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("error", (error) => reject(new Error(`${command} could not be started: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${command} exited with ${code}: ${tail.trim().split("\n").slice(-5).join(" | ")}`));
    });
  });
}
