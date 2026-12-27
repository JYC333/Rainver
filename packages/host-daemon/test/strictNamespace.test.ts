import { mkdir, mkdtemp, rm, symlink, realpath, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { BWRAP_PATH, buildStrictNamespaceCommand } from "../src/strictNamespace.js";
import { daemonRuntimeRoot, launchFailureMessage, planStrictLaunch, runDirForTests as runDir, strictBindsForRun } from "../src/execution.js";
import type { StrictNamespaceRequest } from "../src/strictNamespace.js";

/**
 * The strict namespace is the whole safety model of a shared execution host:
 * a Run on the built-in host is reachable by anyone allowed to dispatch in its
 * Space, and this argv is the only thing between them. These assertions are on
 * the argv rather than on a live `bwrap`, because CI has no bubblewrap and a
 * test that silently skipped would assert nothing at all. A real namespace
 * is verified on a machine.
 */
const base: StrictNamespaceRequest = {
  command: "/usr/bin/agent",
  args: ["--serve"],
  cwd: "/runner/workspaces/project",
  home: "/runner/host/agents/a1/profiles/conversation/c1/opencode/ambient",
  binds: [],
  isolation: { sandbox_mode: "read_write", egress_profile: "default" },
  env: {},
};

/** The `--ro-bind`/`--bind` pairs, as `target → access`. */
function binds(args: string[]): Map<string, "read_only" | "read_write"> {
  const found = new Map<string, "read_only" | "read_write">();
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--ro-bind" || args[i] === "--bind") {
      found.set(args[i + 2]!, args[i] === "--ro-bind" ? "read_only" : "read_write");
    }
  }
  return found;
}


describe("the strict-mode namespace", () => {
  it("exposes only the available CPU mask read-only, without mounting sysfs", () => {
    for (const mode of ["read_only", "read_write"] as const) {
      const mounted = binds(buildStrictNamespaceCommand({ ...base, isolation: { ...base.isolation, sandbox_mode: mode } }).args);
      expect(mounted.get('/sys/devices/system/cpu/possible')).toBe(existsSync('/sys/devices/system/cpu/possible') ? 'read_only' : undefined);
      for (const parent of ['/sys', '/sys/devices', '/sys/devices/system', '/sys/devices/system/cpu']) expect(mounted.has(parent)).toBe(false);
    }
  });
  it("starts from an empty root and runs the command through the readiness handshake", () => {
    const { command, args } = buildStrictNamespaceCommand({ ...base });
    expect(command).toBe(BWRAP_PATH);
    expect(args.slice(0, 5)).toEqual(["--die-with-parent", "--new-session", "--unshare-pid", "--tmpfs", "/"]);
    // `exec "$@"` after reporting on fd 3: without it, a namespace that could
    // not be built is indistinguishable from a runtime that exited at once.
    const separator = args.indexOf("--");
    expect(args.slice(separator + 1)).toEqual([
      "/bin/sh",
      "-c",
      'printf \'ready\\n\' >&3; exec "$@"',
      "strict-launch",
      "/usr/bin/agent",
      "--serve",
    ]);
    expect(args.slice(separator - 2, separator)).toEqual(["--chdir", "/runner/workspaces/project"]);
  });

  it("binds the workspace read-only for a read-only Run and read-write otherwise", () => {
    expect(binds(buildStrictNamespaceCommand({ ...base }).args).get("/runner/workspaces/project")).toBe("read_write");
    const readOnly = buildStrictNamespaceCommand({
      ...base,
      isolation: { sandbox_mode: "read_only", egress_profile: "default" },
    });
    expect(binds(readOnly.args).get("/runner/workspaces/project")).toBe("read_only");
    // HOME stays writable either way: a read-only Run still keeps its own
    // session state, and a runtime that cannot write its profile cannot run.
    expect(binds(readOnly.args).get(base.home)).toBe("read_write");
  });

  it("unshares the network only for the `none` egress profile", () => {
    expect(buildStrictNamespaceCommand({ ...base }).args).not.toContain("--unshare-net");
    const isolated = buildStrictNamespaceCommand({
      ...base,
      isolation: { sandbox_mode: "read_write", egress_profile: "none" },
    });
    expect(isolated.args).toContain("--unshare-net");
  });

  it("exposes nothing beyond the system roots, the workspace, HOME and the stated binds", () => {
    const { args } = buildStrictNamespaceCommand({
      ...base,
      binds: [{ path: "/runner/host/runs/run-1", access: "read_write" }],
    });
    const targets = [...binds(args).keys()];
    expect(targets).toContain("/runner/host/runs/run-1");
    // The instance's other authority roots, the daemon's registration, and
    // every sibling workspace are simply absent.
    expect(targets).not.toContain("/runner/host");
    expect(targets).not.toContain("/runner/workspaces");
    expect(targets).not.toContain("/runner/host/config.json");
  });

  it("keeps the widest access when a path is bound twice, and applies parents before children", () => {
    const { args } = buildStrictNamespaceCommand({
      ...base,
      binds: [
        { path: "/tools/opencode", access: "read_only" },
        { path: "/tools/opencode/home", access: "read_write" },
        { path: "/tools/opencode", access: "read_write" },
      ],
    });
    const mounted = binds(args);
    expect(mounted.get("/tools/opencode")).toBe("read_write");
    expect(mounted.get("/tools/opencode/home")).toBe("read_write");
    const order = [...mounted.keys()];
    expect(order.indexOf("/tools/opencode")).toBeLessThan(order.indexOf("/tools/opencode/home"));
  });

  it("mounts what the caller found at a path, wherever a link there leads by now", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "strict-source-")));
    try {
      const [link, found, later] = ["link", "found", "later"].map((name) => join(root, name)) as [string, string, string];
      await symlink(later, link);
      const mounts = (access: "read_only" | "read_write", ...visible: string[]) => buildStrictNamespaceCommand({
        ...base, binds: [{ path: link, access }, { path: link, source: found, access }, ...visible.map((path) => ({ path, access: "read_only" as const }))],
      }).args.join(" ");
      expect(mounts("read_only", later)).toContain(`--ro-bind ${found} ${link}`);
      expect(mounts("read_write", later)).toContain(`--bind ${found} ${link}`);
      expect(mounts("read_only", found, later)).toContain(`--symlink ${found} ${link}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a bound executable alias a link to its visible real path, so siblings resolve beside it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "strict-alias-")));
    try {
      // `~/.local/bin/codex` → `…/current/bin/codex`, where `current` → `releases/1`.
      const realBin = join(root, "packages/releases/1/bin");
      await mkdir(realBin, { recursive: true });
      await writeFile(join(realBin, "codex"), "");
      await symlink(join(root, "packages/releases/1"), join(root, "packages/current"));
      await mkdir(join(root, "local/bin"), { recursive: true });
      const alias = join(root, "local/bin/codex"), hop = join(root, "packages/current/bin/codex");
      await symlink(hop, alias);
      // A link whose target nothing else exposes keeps today's file bind.
      await mkdir(join(root, "elsewhere"));
      await writeFile(join(root, "elsewhere/tool"), "");
      const unexposed = join(root, "local/bin/tool");
      await symlink(join(root, "elsewhere/tool"), unexposed);
      // A link inside a directory that is already visible needs nothing.
      await symlink(join(realBin, "codex"), join(realBin, "codex-alias"));

      const { args } = buildStrictNamespaceCommand({
        ...base,
        binds: [alias, hop, realBin, unexposed, join(realBin, "codex-alias")].map((path) => ({ path, access: "read_only" as const })),
      });
      const links = new Map<string, string>();
      for (let i = 0; i < args.length; i += 1) if (args[i] === "--symlink") links.set(args[i + 2]!, args[i + 1]!);
      // Straight to the real file: a link to the hop would put the binary in
      // `current/bin`, which is not bound, and its helpers would still be missing.
      expect(links.get(alias)).toBe(join(realBin, "codex"));
      expect(binds(args).has(alias)).toBe(false);
      // The hop is a file under a linked directory, not a link; it stays a bind.
      expect(binds(args).get(hop)).toBe("read_only");
      expect(binds(args).get(realBin)).toBe("read_only");
      expect(binds(args).get(unexposed)).toBe("read_only");
      expect(links.has(unexposed)).toBe(false);
      expect(links.has(join(realBin, "codex-alias"))).toBe(false);
      expect(binds(args).has(join(realBin, "codex-alias"))).toBe(false);
      // Links come after every bind, so no later bind can shadow one.
      const lastBind = Math.max(...args.flatMap((arg, i) => (arg === "--ro-bind" || arg === "--bind" ? [i] : [])));
      expect(args.indexOf("--symlink")).toBeGreaterThan(lastBind);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("makes such a link to what the system finds, not to what its text names, unless the caller says what it leads to", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "strict-alias-")));
    try {
      const [found, named, alias] = ["real/release", "release", "alias"].map((name) => join(root, name)) as [string, string, string];
      for (const directory of [found, named, join(root, "real/sub")]) await mkdir(directory, { recursive: true });
      for (const directory of [found, named]) await writeFile(join(directory, "tool"), "");
      await symlink("real/sub", join(root, "mid"));
      await symlink("mid/../release/tool", alias);
      const link = (source?: string) => {
        const { args } = buildStrictNamespaceCommand({ ...base, binds: [{ path: alias, ...(source ? { source } : {}) }, { path: found }, { path: named }].map((bind) => ({ ...bind, access: "read_only" as const })) });
        return args.slice(args.indexOf("--symlink"), args.indexOf("--symlink") + 3);
      };
      expect(link()).toEqual(["--symlink", join(found, "tool"), alias]);
      expect(link(join(named, "tool"))).toEqual(["--symlink", join(named, "tool"), alias]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("has the links and empty directories it is given where nothing is mounted, and mounts a bind where such a link leads", () => {
    const { args } = buildStrictNamespaceCommand({
      ...base,
      isolation: { ...base.isolation, sandbox_mode: "read_only" },
      cwd: "/names/owner/project",
      binds: [{ path: "/data/tool", access: "read_only" }, { path: "/names/owner/run", access: "read_write" }],
      links: [
        { path: "/names", target: "data/../data/names" }, { path: "/bin", target: "usr/bin" }, { path: "/sbin", target: "elsewhere" },
        { path: "/data/tool/alias", target: "../other" }, { path: "/etc/alternatives/tool", target: "/data/tool/run" },
      ],
      directories: ["/data/sub", "/data", "/data/tool", "/data/tool/inner", "/usr/lib", "/data/sub"],
    });
    const mounted = binds(args), made = (option: string, count: number) => args.flatMap((arg, i) => (arg === option ? [args.slice(i + 1, i + 1 + count)] : []));
    expect(mounted.get("/data/names/owner/project")).toBe("read_only");
    expect(mounted.get("/data/names/owner/run")).toBe("read_write");
    expect([...mounted.keys()].filter((path) => path.startsWith("/names"))).toEqual([]);
    // `/bin` is then a link too, as `/usr` is mounted, and `/sbin` is not, as nothing else has what is in it.
    expect(mounted.has("/bin")).toBe(false);
    expect(mounted.get("/sbin")).toBe("read_only");
    expect(made("--symlink", 2)).toEqual([["data/../data/names", "/names"], ["usr/bin", "/bin"]]);
    expect(made("--dir", 1)).toEqual([["/data/sub"]]);
    expect(args[args.indexOf("--chdir") + 1]).toBe("/names/owner/project");
  });

  it("sets HOME to the namespace's own home and marks the Run as already isolated", () => {
    const { env:environment } = buildStrictNamespaceCommand({ ...base, env: { LANG: "C.UTF-8" } });
    expect(environment).toMatchObject({ HOME: base.home, LANG: "C.UTF-8", RAINVER_STRICT_SANDBOX: "1" });
  });

  it("refuses a relative or unnormalized path rather than building a namespace around it", () => {
    expect(() => buildStrictNamespaceCommand({ ...base, cwd: "relative/path" })).toThrow(/absolute/);
    expect(() => buildStrictNamespaceCommand({ ...base, binds: [{ path: "/runner/../etc", access: "read_only" }] }))
      .toThrow(/absolute/);
  });
});

describe("what a strict Run is given besides its workspace", () => {
  const inputs = {
    runDir: "/runner/host/runs/run-1",
    profileDir: "/runner/host/agents/a1/profiles/conversation/c1/opencode/ambient",
    loginHome: "/runner/host/managed-state/opencode/home",
    toolTree: "/runner/host/tools/opencode/1.18",
    runtimeRoot: "/app",
  };

  it("carries the run directory, the Agent's profile, its login home and the daemon's own tree", () => {
    expect(strictBindsForRun(inputs)).toEqual([
      { path: "/runner/host/runs/run-1", access: "read_write" },
      // The ACP adapter this daemon spawns and the `rainver` command it hands
      // the Run both live here; an empty root has neither otherwise.
      { path: "/app", access: "read_only" },
      { path: inputs.profileDir, access: "read_write" },
      // Read-only: the profile links the credential out of it and the daemon
      // never reads the bytes (ADR 0008).
      // Read-only, and it stays read-only: on a shared host this is the
      // instance's one subscription login, and a Run that could rewrite it
      // could bill every other member's Runs to an account of its choosing.
      { path: inputs.loginHome, access: "read_only" },
      // The managed copy's versioned executable tree is separately read-only;
      // its stable login HOME is the read-only bind immediately above.
      { path: inputs.toolTree, access: "read_only" },
    ]);
  });

  it("gives an unbound Run with the machine's own copy no profile or tool tree to leak through", () => {
    expect(strictBindsForRun({ ...inputs, profileDir: null, loginHome: null, toolTree: null }))
      .toEqual([
        { path: "/runner/host/runs/run-1", access: "read_write" },
        { path: "/app", access: "read_only" },
      ]);
  });

  it("resolves the install root, not this package, so its dependency trees are inside it", () => {
    expect(daemonRuntimeRoot("file:///opt/rainver-host/node_modules/@rainver/host-daemon/dist/execution.js"))
      .toBe("/opt/rainver-host");
  });

  it('bounds installed runtime roots in both layouts and through HOME aliases', async () => {
    const root=await mkdtemp(join(tmpdir(),'runtime-root-home-'));
    try {
      const home=join(root,'home'), app=join(home,'.local/releases/x/app');
      await mkdir(join(app,'dist'),{recursive:true});await mkdir(join(app,'node_modules'));
      const alias=join(root,'alias');await symlink(home,alias);
      for(const withModules of [false,true]){
        if(withModules)await mkdir(join(home,'node_modules'));
        for(const base of [home,alias]){
          const url=pathToFileURL(join(base,'.local/releases/x/app/dist/execution.js')).href;
          const chosen=daemonRuntimeRoot(url,{HOME:home});
          expect(await realpath(chosen)).toBe(app);
        }
      }
      const pkg=join(home,'node_modules/@rainver/host-daemon');await mkdir(join(pkg,'dist'),{recursive:true});
      for(const base of [home,alias]){
        const chosen=daemonRuntimeRoot(pathToFileURL(join(base,'node_modules/@rainver/host-daemon/dist/execution.js')).href,{HOME:home});
        expect(await realpath(chosen)).toBe(pkg);
      }
      // Shared strict mode explicitly retains its existing install-root behavior.
      expect(daemonRuntimeRoot(pathToFileURL(join(app,'dist/execution.js')).href,null)).toBe(home);
    }finally{await rm(root,{recursive:true,force:true});}
  });

  it("climbs to the highest ancestor holding a dependency tree when there is no node_modules segment", async () => {
    // The container's layout: the daemon at `<root>/packages/host-daemon/dist`
    // with dependency trees at both `<root>/packages/host-daemon/node_modules`
    // and `<root>/node_modules`. Stopping at the package's own parent would
    // leave the ACP adapter and the `rainver` command outside the namespace.
    const root = await mkdtemp(join(tmpdir(), "rainver-runtime-root-"));
    await mkdir(join(root, "node_modules"), { recursive: true });
    await mkdir(join(root, "packages", "host-daemon", "node_modules"), { recursive: true });
    await mkdir(join(root, "packages", "host-daemon", "dist"), { recursive: true });
    try {
      expect(daemonRuntimeRoot(pathToFileURL(join(root, "packages", "host-daemon", "dist", "execution.js")).href))
        .toBe(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * What a strict launch actually hands the agent process.
 *
 * This is where a shared execution host's isolation is decided — the
 * environment, the HOME, the binds — and none of it is observable from a test
 * that would have to spawn `bwrap` to see it.
 */
describe("planning a strict launch", () => {
  const plan = (overrides: Partial<Parameters<typeof planStrictLaunch>[0]> = {}) => planStrictLaunch({ egress: {},
    runId: "run-1",
    runDir: "/runner/host/runs/run-1",
    command: "/usr/bin/agent",
    args: ["--serve"],
    cwd: "/runner/workspaces/project",
    derivedEnv: { RAINVER_OUTPUT_DIR: "/runner/host/runs/run-1/outputs", CLAUDE_CONFIG_DIR: "/profile" },
    ambient: {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      HOME: "/runner/host/home",
      // The instance's internal token: `sandbox-runner` receives it through
      // `.runner.env`, and the control plane accepts it as
      // `x-rainver-internal-token` on the internal credential and execution
      // routes, from the very network this namespace shares.
      SANDBOX_RUNNER_TOKEN: "the-instance-internal-token",
      RAINVER_BUILTIN_HOST_CREDENTIAL: "/runner/builtin-host/registration.json",
      ANTHROPIC_API_KEY: "sk-machine",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-from-this-machine",
    },
    isolation: { sandbox_mode: "read_write", egress_profile: "default" },
    profileDir: "/profile",
    loginHome: null,
    toolTree: null,
    runtimeRoot: "/app",
    ...overrides,
  });

  it('rejects whole-HOME runtime and CA roots in the personal read plan',()=>{
    for(const overrides of [{runtimeRoot:'/owner'},{readOnlyExecutables:[{path:'/owner'}]}]){
      expect(()=>plan({personalAmbient:{HOME:'/owner'},...overrides})).toThrow(/expose a login HOME/);
    }
  });

  it('preserves manifest HOME while the Run planner explicitly chooses private HOME', () => {
    expect(buildStrictNamespaceCommand({...base, env: {HOME: '/manifest/home'}}).env.HOME).toBe('/manifest/home');
    expect(plan({derivedEnv: {HOME: '/manifest/home'}}).env.HOME).toBe('/runner/host/runs/run-1/home');
  });

  it("gives the agent an allowlisted environment, never this container's own", () => {
    const { env } = plan();
    expect(env).toMatchObject({ PATH: "/usr/bin", LANG: "C.UTF-8", RAINVER_OUTPUT_DIR: "/runner/host/runs/run-1/outputs" });
    // A trusted host keeps the machine's environment because it is the
    // owner's machine. A strict host is nobody's machine and its environment
    // is the instance's.
    expect(env).not.toHaveProperty("SANDBOX_RUNNER_TOKEN");
    expect(env).not.toHaveProperty("RAINVER_BUILTIN_HOST_CREDENTIAL");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(Object.values(env)).not.toContain("the-instance-internal-token");
    expect(Object.values(env)).not.toContain("sk-machine");
    expect(Object.values(env)).not.toContain("oauth-from-this-machine");
  });

  it("gives each Run its own HOME instead of one the whole instance shares", () => {
    // The container's HOME, and a managed copy's shared login home, both reach
    // this point as ordinary environment; neither may become the directory a
    // Run writes its vendor history and scratch files into.
    expect(plan().home).toBe("/runner/host/runs/run-1/home");
    expect(plan({ derivedEnv: { HOME: "/runner/host/tools/opencode/1.18/home" } }).home)
      .toBe("/runner/host/runs/run-1/home");
    expect(plan().env.HOME).toBe("/runner/host/runs/run-1/home");
  });

  it("keeps Claude's shared credential store read-only while its session profile stays writable", () => {
    const loginHome = "/runner/host/managed-state/claude_code/home";
    const storage = join(loginHome, ".claude");
    const launch = plan({ loginHome, derivedEnv: {
      CLAUDE_CONFIG_DIR: "/profile/.claude", CLAUDE_SECURESTORAGE_CONFIG_DIR: storage,
    } });
    expect(launch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(storage);
    expect(binds(launch.args).get(loginHome)).toBe("read_only");
    expect(binds(launch.args).get("/profile")).toBe("read_write");
    expect(binds(launch.args).has(storage)).toBe(false);
  });

  it("falls closed when the dispatch stated no isolation policy", () => {
    const { args } = plan({ isolation: undefined });
    expect(args).toContain("--unshare-net");
    expect(binds(args).get("/runner/workspaces/project")).toBe("read_only");
  });

  it("binds authorized attachment Locations without widening the Run isolation", () => {
    const attachedPath = "/runner/workspaces/shared/docs";
    const writable = plan({
      workspaceBinds: [{ path: attachedPath, access_mode: "write" }],
    });
    expect(binds(writable.args).get(attachedPath)).toBe("read_write");

    const readOnly = plan({
      isolation: { sandbox_mode: "read_only", egress_profile: "default" },
      workspaceBinds: [{ path: attachedPath, access_mode: "write" }],
    });
    expect(binds(readOnly.args).get(attachedPath)).toBe("read_only");
  });

  it("refuses a run id that would place the run directory outside the daemon's own", () => {
    // `join` normalizes `../..` away, so the escaped path looks ordinary by
    // the time a namespace is built around it. The guard is on the id.
    expect(() => runDir("../..")).toThrow(/usable directory name/);
    expect(() => runDir("run/../../etc")).toThrow(/usable directory name/);
  });
});

describe("what a strict run's failure is reported as", () => {
  const failure = (overrides: Partial<Parameters<typeof launchFailureMessage>[0]> = {}) => launchFailureMessage({
    namespaceReady: true,
    timedOut: false,
    terminationRequested: false,
    exitCode: 0,
    stderrTail: "",
    ...overrides,
  });

  it("blames the namespace only when nothing else stopped the run", () => {
    expect(failure({ namespaceReady: false, exitCode: 1, stderrTail: "bwrap: Can't find source path" }))
      .toBe("This run's isolation namespace failed to start. bwrap: Can't find source path");
  });

  it("does not blame the namespace for a run something else killed", () => {
    // A cancel and a timeout both stop the child before it can report on
    // fd 3. Reporting a namespace failure there would blame the isolation for
    // a run that was working — and `timed_out` alone does not distinguish a
    // deliberate cancel.
    expect(failure({ namespaceReady: false, terminationRequested: true, exitCode: 143, stderrTail: "" })).toBeNull();
    expect(failure({ namespaceReady: false, timedOut: true, exitCode: 137, stderrTail: "" })).toBeNull();
  });

  it("reports an ordinary non-zero exit the way it always did", () => {
    expect(failure({ exitCode: 2, stderrTail: "usage: agent" })).toBe("usage: agent");
    expect(failure({ exitCode: 0, stderrTail: "a warning" })).toBeNull();
  });
});

it('passes environment values through the child environment, never the public command line',()=>{
 const plan=buildStrictNamespaceCommand({...base,env:{SYNTHETIC_TOKEN:'synthetic-secret-value',HTTPS_PROXY:'http://fixture:secret@127.0.0.1:9'}});
 expect(plan.env.SYNTHETIC_TOKEN).toBe('synthetic-secret-value');expect(plan.env.HTTPS_PROXY).toContain('fixture:secret');
 expect(plan.args.join(' ')).not.toContain('synthetic-secret-value');expect(plan.args.join(' ')).not.toContain('fixture:secret');
});
