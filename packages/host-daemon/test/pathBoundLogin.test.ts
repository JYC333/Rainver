import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planStrictLaunch } from "../src/execution.js";
import { preparePathBoundLogin } from "../src/pathBoundLogin.js";
import { clearStateRootEnv, materializeProviderBinding } from "../src/providerBinding.js";
import { loggedIn } from "../src/tools.js";

const runtime = "acp_minimax_code";
const state = {
  env: { MINIMAX_DATA_DIR: ".minimax", MAVIS_DATA_DIR: ".minimax" },
  home_subdir: ".minimax", credential_file: "auth.json", path_bound_login: "minimax-code-v1" as const,
};
const binding = {
  profile_key: "agents/a/conversation/c/acp_minimax_code/ambient",
  credential_source: "host_login" as const, env: {}, profile_env: state.env, files: [],
  login_link: { path_bound_login: state.path_bound_login },
};

describe.skipIf(process.platform !== "linux")("path-bound installation logins", () => {
  let base: string, home: string, profile: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "login-layout-"));
    home = join(base, "login");
    profile = join(base, "agent");
    mkdirSync(profile);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function account(region: string) {
    const dir = join(home, ".minimax/auth/prod", region, "mcode-public");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const file of ["auth.json", "auth-state.json"]) writeFileSync(join(dir, file), "fixture", { mode: 0o600 });
    return dir;
  }

  it.each(["en", "cn"])("projects only the %s login pair with private session storage", async region => {
    const dir = account(region);
    const cache = join(home, ".minimax-code/acp-releases");
    mkdirSync(cache, { recursive: true });
    expect(await loggedIn(runtime, home, state)).toBe(true);
    await expect(materializeProviderBinding(binding, profile, home)).rejects.toThrow(/isolated mount/);
    const login = preparePathBoundLogin(runtime, binding, profile, home);
    const root = join(home, ".minimax");
    expect(login.env).toEqual({ MINIMAX_DATA_DIR: root, MAVIS_DATA_DIR: root, MCODE_ACP_CACHE_DIR: cache });
    expect(login.files).toEqual([join(dir, "auth.json"), join(dir, "auth-state.json")]);
    expect(readdirSync(join(profile, ".minimax"))).toEqual(["auth"]);
    expect(readdirSync(join(profile, ".minimax/auth"))).toEqual([]);
    const { args } = planStrictLaunch({
      pathBoundLogin: login, runId: "test", runDir: join(base, "run"), command: "/usr/bin/true",
      args: [], cwd: join(base, "work"), derivedEnv: login.env, ambient: {}, egress: {},
      isolation: { sandbox_mode: "read_only", egress_profile: "default" },
      profileDir: profile, loginHome: home, toolTree: null, runtimeRoot: join(base, "runtime"),
    });
    expect(args).not.toContain(home);
    expect(args).not.toContain(profile);
    expect(args).not.toContain("--dev-bind");
    expect(args.join(" ")).toContain(`--bind ${profile}/.minimax ${root} --perms 0700 --tmpfs ${root}/auth`);
    for (const file of [...login.files, cache]) expect(args.join(" ")).toContain(`--ro-bind ${file} ${file}`);
  });

  it("rejects partial, ambiguous, symlinked and mismatched logins without falling back to the machine", async () => {
    const prepare = () => preparePathBoundLogin(runtime, binding, profile, home);
    const dir = account("cn");
    const other = { ...binding, profile_key: "agents/a/conversation/c/other/ambient" };
    expect(() => preparePathBoundLogin(runtime, other, profile, home)).toThrow(/profile/);
    expect(() => preparePathBoundLogin("other", other, profile, home)).toThrow(/layout/);
    expect(() => preparePathBoundLogin(runtime, { ...binding, credential_source: "provider_lease" }, profile, home)).toThrow();
    expect(() => preparePathBoundLogin(runtime, { ...binding, profile_env: { HOME: "." } }, profile, home)).toThrow();
    const file = join(dir, "auth.json");
    rmSync(file);
    expect(await loggedIn(runtime, home, state)).toBe(false);
    expect(prepare).toThrow(/login/);
    symlinkSync(join(dir, "auth-state.json"), file);
    expect(prepare).toThrow(/login/);
    rmSync(file);
    account("cn");
    symlinkSync(dir, join(profile, ".minimax"));
    expect(prepare).toThrow(/Unsafe/);
    account("en");
    expect(prepare).toThrow(/login/);
    expect(await loggedIn(runtime, home, state)).toBe(false);
  });

  it("drops inherited API keys, account and state overrides", () => {
    expect(clearStateRootEnv({ MINIMAX_API_KEY: "x", MAVIS_REGION: "cn", MCODE_ACP_CACHE_DIR: "/bad",
      MINIMAX_DATA_DIR: "/bad", __MAVIS_TOKEN: "x", HOME: "/keep" }, runtime)).toEqual({ HOME: "/keep" });
  });
});
