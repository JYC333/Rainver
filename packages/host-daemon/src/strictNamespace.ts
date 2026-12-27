import { pathBoundMounts, type PathBoundLogin } from "./pathBoundLogin.js";
import type { ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HostLaunchIsolation } from "@rainver/protocol";
import { MODEL_CHANNEL_FORWARDER_SOURCE } from "./modelChannel.js";
import { followPath, namespaceKeeps, type NeededPackage } from "./namespacePaths.js";

/**
 * The strict-mode namespace: one rootless bubblewrap mount/PID namespace per
 * Run. A `strict` host wraps every Run; an updated personal Linux Host also
 * uses this mechanism for explicit, locally verified read-only reviews.
 * Ordinary trusted writes remain native.
 *
 * Bind each path at its own path. The daemon is the only component that
 * resolves paths (B64), and the values it has already materialized —
 * `RAINVER_CLI`, `RAINVER_OUTPUT_DIR`, a runtime profile's state-root
 * variables, a managed copy's manifest command — are absolute paths on this
 * machine. Remapping them onto canonical targets would have to be undone in
 * every environment variable the daemon writes. Containment is an empty root
 * plus an explicit allowlist.
 */
export interface StrictBind {
  path: string;
  /**
   * The file or directory `path` was already found to lead to, when the caller
   * resolved it. It is mounted at `path` and no link of `path` is followed
   * again, so one led elsewhere since cannot change what is mounted.
   */
  source?: string;
  access: "read_only" | "read_write";
}

export interface StrictNamespaceRequest {
  pathBoundLogin?: PathBoundLogin;
  command: string;
  args: string[];
  /** The Run's working directory on this machine; bound per `sandbox_mode`. */
  cwd: string;
  /** HOME inside the namespace — the Agent's runtime profile or the run's own home. */
  home: string;
  /** Everything else this Run must see: its run directory, a managed copy's tree, the daemon's own package. */
  binds: StrictBind[];
  /**
   * Links of the Host to have in the namespace with their own text, and
   * directories to have there with nothing in them, for a path to lead where it
   * does on the Host. None is itself reached through a link, and nothing is
   * visible for them being there. A bind whose path leads through such a link is
   * mounted where that leads.
   */
  links?: ReadonlyArray<{ path: string; target: string }>;
  directories?: readonly string[];
  /** Scripts and packages for which Node must not get another file, or run it as another kind of script: else there is no namespace. Nothing is mounted for them. */
  needed?: readonly NeededPackage[];
  isolation: HostLaunchIsolation;
  env: Record<string, string>;
  /**
   * The model channel of an egress-`none` Run (`modelChannel.ts`): the relay
   * socket's directory, bound read-only, and the loopback port the in-namespace
   * forwarder listens on before the runtime starts. Refused with any other
   * egress profile.
   */
  modelChannel?: { node: string; directory: string; socketPath: string; port: number };
}

/** Inside the namespace's private `/tmp`; the forwarder creates it once it listens. */
const MODEL_CHANNEL_READY = "/tmp/.rainver-model-channel-ready";

export const BWRAP_PATH = "/usr/bin/bwrap";

/**
 * Base system paths. Bound read-only when present rather than unconditionally:
 * `/lib64` does not exist on arm64, and an absent bind target aborts bwrap
 * before the Run ever starts.
 */
const SYSTEM_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"];

// TCMalloc runtimes read the possible CPU mask during process initialization.
// Expose only this non-writable topology file, never the surrounding sysfs tree.
const CPU_TOPOLOGY_FILES = ["/sys/devices/system/cpu/possible"];

/**
 * The minimum an ordinary process needs to resolve users, time zones, DNS and
 * TLS roots. Each entry is here because a run fails without it. Do not trim
 * the list by guess.
 */
const ETC = [
  "/etc/alternatives",
  "/etc/ca-certificates.conf",
  "/etc/gai.conf",
  "/etc/group",
  "/etc/host.conf",
  "/etc/hostname",
  "/etc/hosts",
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/nsswitch.conf",
  "/etc/passwd",
  "/etc/resolv.conf",
  "/etc/ssl/certs",
  "/etc/ssl/openssl.cnf",
  "/etc/timezone",
];

/**
 * Environment a strict namespace always exports, whatever the runtime.
 *
 * `RAINVER_STRICT_SANDBOX` marks the namespace for anything downstream that
 * needs to know it is inside one. Codex does not read it; the daemon consumes
 * the same fact (`trust === "strict"`) by writing
 * `sandbox_mode = "workspace-write"` into that copy's `config.toml` before
 * spawn (`codexStrictSandbox.ts`). That switch stops Codex's default
 * read-only sandbox stacking on top of this namespace.
 */
const STRICT_SANDBOX_ENV: Readonly<Record<string, string>> = Object.freeze({
  RAINVER_STRICT_SANDBOX: "1",
});

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** A bind whose path is not absolute, or which escapes into `..`, is a bug on this side of the wire, not a Run failure to report later. */
function assertAbsolute(label: string, path: string): string {
  const resolved = resolve(path);
  if (path !== resolved) throw new Error(`strict namespace ${label} must be an absolute, normalized path: ${path}`);
  return resolved;
}

/**
 * Deduplicates binds by path, keeping the widest access.
 *
 * bwrap applies binds in order and a later one silently shadows an earlier
 * one, so a run directory bound read-write after the config directory was
 * bound read-only would look correct and be read-only. Resolving it here keeps
 * the argv a statement of intent.
 */
function mergeBinds(binds: StrictBind[], placed: (path: string) => string): StrictBind[] {
  const byPath = new Map<string, StrictBind>();
  for (const bind of binds) {
    const path = placed(assertAbsolute("bind", bind.path));
    const existing = byPath.get(path);
    const source = existing?.source ?? (bind.source === undefined ? undefined : assertAbsolute("bind source", bind.source));
    byPath.set(path, { path, ...(source === undefined ? {} : { source }),
      access: existing?.access === "read_write" || bind.access === "read_write" ? "read_write" : "read_only" });
  }
  // Parents before children: a child bound inside a parent must be applied
  // after it, or the parent's bind replaces the child's mountpoint.
  return [...byPath.values()]
    .sort(({ path: a }, { path: b }) => (a.length === b.length ? a.localeCompare(b) : a.length - b.length));
}

/** Whether `path` is one of `roots` or inside one, other than itself. */
function coveredBy(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => root !== path && (path.startsWith(`${root}/`) || root === "/"));
}

/**
 * The real path behind a read-only bind that is itself a symlink, when that
 * real path is already visible through another bind; null otherwise.
 *
 * `--ro-bind` of a link mounts its target *at the link's path*, and a binary
 * started through it then sees that path as its own location
 * (`/proc/self/exe`). A runtime that finds its helpers next to itself — Codex's
 * `codex-code-mode-host` beside `~/.local/bin/codex`'s real target — looks in
 * the link's directory and finds nothing. Such an alias becomes a link to the
 * real path instead. One whose target is not otherwise visible stays a bind.
 * The real path is the caller's (`source`), who knows what follows the link, or
 * else the one the system has.
 */
function visibleAliasTarget({ path, source }: StrictBind, visible: readonly string[]): string | null {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    const target = source ?? realpathSync.native(path);
    return target !== path && visible.some((root) => target === root || target.startsWith(`${root}/`) || root === "/")
      ? target
      : null;
  } catch {
    return null;
  }
}

/** What a namespace says on fd 3 once it is built, right before its command is executed. */
const NAMESPACE_READY = "ready\n";

/**
 * Tells once whether what a namespace said on fd 3 is that it is built, as soon
 * as that is clear. If it ends without having said either, this tells nothing.
 * The child's `close` comes after all that was said, so who has been told
 * nothing by then knows that the command was never executed. It does not know
 * that it was, if told it is built: `exec` comes after that and can fail.
 *
 * The command has fd 3 too. What it writes there is read and dropped, so that
 * it neither gets anywhere nor blocks the command.
 */
export function onNamespaceReport(child: ChildProcess, report: (built: boolean) => void): void {
  // None if the process could not even be made. Its `error` event says so.
  const stream = child.stdio?.[3];
  let said = "";
  let reported = false;
  stream?.on("data", (chunk: Buffer) => {
    if (reported) return;
    said = (said + chunk.toString("latin1")).slice(0, NAMESPACE_READY.length);
    if (said !== NAMESPACE_READY && NAMESPACE_READY.startsWith(said)) return;
    reported = true;
    report(said === NAMESPACE_READY);
  });
  // What cannot be read was not said. Unheard, the error would end the daemon.
  stream?.on("error", () => {});
}

/**
 * Builds the full `bwrap` argv for one Run.
 *
 * The child is started through `sh -c` so the namespace can report readiness
 * on fd 3 before `exec`ing the runtime. That is how "the namespace could not
 * be built" stays distinct from "the runtime exited immediately", which are
 * the same exit code otherwise. Do not drop the readiness report
 * (`onNamespaceReport`).
 */
export function buildStrictNamespaceCommand(request: StrictNamespaceRequest): { command: string; args: string[]; env:Record<string,string> } {
  const cwd = assertAbsolute("cwd", request.cwd);
  const home = assertAbsolute("home", request.home);
  const args = [
    "--die-with-parent",
    "--new-session",
    "--unshare-pid",
    "--tmpfs",
    "/",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  const links = new Map((request.links ?? []).map(({ path, target }) => [assertAbsolute("link", path), target]));
  const placed = (path: string) => followPath(path, (at) => links.get(at) ?? null);
  // `/bin` as the link it is on the Host, if what that leads to is mounted anyway.
  for (const root of SYSTEM_ROOTS) if (links.has(root) && !coveredBy(placed(root), SYSTEM_ROOTS)) links.delete(root);
  const systemRoots = SYSTEM_ROOTS.filter((root) => exists(root) && !links.has(root));
  for (const root of systemRoots) args.push("--ro-bind", root, root);
  for (const path of ETC) if (exists(path)) args.push("--ro-bind", path, path);
  for (const path of CPU_TOPOLOGY_FILES) if (exists(path)) args.push("--ro-bind", path, path);
  // `none` receives a network namespace of its own, and is the only profile
  // that *confines* a Run's network. `default` and `install` keep the
  // container's stack and are pointed at the daemon's egress proxy with
  // `HTTP_PROXY` — policy and a record for a cooperating runtime, not a
  // boundary against one that opens its own socket (`egressProxy.ts`).
  if (request.isolation.egress_profile === "none") args.push("--unshare-net");

  const channel = request.modelChannel;
  if (channel && request.isolation.egress_profile !== "none") throw new Error("A model channel is only valid in a namespace with egress none");
  const channelBinds: StrictBind[] = channel
    ? [{ path: placed(assertAbsolute("model channel", channel.directory)), access: "read_only" }, { path: placed(assertAbsolute("node", channel.node)), access: "read_only" }]
    : [];

  const workspaceAccess = request.isolation.sandbox_mode === "read_only" ? "read_only" : "read_write";
  const merged = mergeBinds([{ path: cwd, access: workspaceAccess }, { path: home, access: "read_write" }, ...request.binds], placed);
  // After the merge, never widened by it: the socket directory sits inside the
  // read-write run directory and must stay read-only on top of it.
  for (const bind of channelBinds) {
    const index = merged.findIndex((entry) => entry.path === bind.path);
    if (index >= 0) merged.splice(index, 1);
    merged.push(bind);
  }
  const visible = [...systemRoots, ...merged.map((bind) => bind.path)];
  const aliases: Array<{ path: string; target: string }> = [];
  for (const bind of merged) {
    const target = bind.access === "read_only" ? visibleAliasTarget(bind, visible) : null;
    if (target) {
      // Inside an already visible directory the host's own link is there.
      if (!coveredBy(bind.path, visible)) aliases.push({ path: bind.path, target });
      continue;
    }
    // No `--dir` first: bwrap creates a missing destination for a bind, and an
    // explicit `--dir` on a path whose parent is also bound would replace that
    // parent's content with an empty directory.
    args.push(bind.access === "read_only" ? "--ro-bind" : "--bind", bind.source ?? bind.path, bind.path);
  }
  // After every bind, so none can shadow a link or the directory it is made in.
  for (const alias of aliases) args.push("--symlink", alias.target, alias.path);
  // What is visible already has its own of these.
  const there = [...visible, ...ETC, "/proc", "/dev"];
  const missing = (path: string) => !there.includes(path) && !coveredBy(path, there);
  const made = [...links].filter(([path]) => missing(path));
  for (const [path, target] of made) args.push("--symlink", target, path);
  // Each of the above has made the directories that it is in.
  const parents = new Set<string>();
  for (const path of [...visible, ...aliases.map((alias) => alias.path), ...made.map(([path]) => path)]) {
    for (let parent = dirname(path); !parents.has(parent); parent = dirname(parent)) parents.add(parent);
  }
  for (const path of new Set(request.directories)) if (missing(assertAbsolute("directory", path)) && !parents.has(path)) args.push("--dir", path);

  if (request.pathBoundLogin) args.push(...pathBoundMounts(request.pathBoundLogin));

  // Of all that is made above, the last for each path.
  if (request.needed?.length && !request.needed.every(namespaceKeeps(args))) {
    throw new Error("A Node script or package takes a file from outside itself that this namespace does not have; without it Node would load another file, or the same one in another way");
  }

  if (channel) {
    // The forwarder gets no stdin, stdout or readiness fd: those belong to the
    // runtime's protocol stream and the daemon's handshake. Readiness is
    // reported only once it listens, so the runtime never starts before its
    // model is reachable, and a forwarder that cannot start fails the launch
    // as a namespace failure.
    args.push(
      "--chdir",
      cwd,
      "--",
      "/bin/sh",
      "-c",
      'n="$1"; s="$2"; k="$3"; p="$4"; shift 4; "$n" -e "$s" "$k" "$p" ' + MODEL_CHANNEL_READY + ' </dev/null >/dev/null 3>&- &'
        + ' i=0; while [ ! -e ' + MODEL_CHANNEL_READY + ' ]; do i=$((i+1)); if [ "$i" -gt 500 ]; then echo "model channel did not start" >&2; exit 125; fi; sleep 0.01; done;'
        + ' printf \'ready\\n\' >&3; exec "$@"',
      "strict-launch",
      channel.node,
      MODEL_CHANNEL_FORWARDER_SOURCE,
      channel.socketPath,
      String(channel.port),
      request.command,
      ...request.args,
    );
    return { command: BWRAP_PATH, args, env:{HOME:home,...request.env,...STRICT_SANDBOX_ENV} };
  }
  args.push(
    "--chdir",
    cwd,
    "--",
    "/bin/sh",
    "-c",
    'printf \'ready\\n\' >&3; exec "$@"',
    "strict-launch",
    request.command,
    ...request.args,
  );
  return { command: BWRAP_PATH, args, env:{HOME:home,...request.env,...STRICT_SANDBOX_ENV} };
}
