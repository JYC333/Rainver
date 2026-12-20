// Linux, built Host and working bubblewrap. No vendor process, real account or network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePathBoundLogin } from "../dist/pathBoundLogin.js";
import { buildStrictNamespaceCommand } from "../dist/strictNamespace.js";

const base = mkdtempSync(join(tmpdir(), "rainver-login-"));
try {
  const login = join(base, "login");
  const cwd = join(base, "work");
  mkdirSync(cwd);
  const account = join(login, ".minimax/auth/prod/en/mcode-public");
  mkdirSync(account, { recursive: true, mode: 0o700 });
  for (const file of ["auth.json", "auth-state.json"]) {
    writeFileSync(join(account, file), "synthetic", { mode: 0o600 });
  }
  writeFileSync(join(login, ".minimax/session"), "installation");
  writeFileSync(join(login, "other"), "private");
  for (const [agent, previous] of [["first", ""], ["second", ""], ["first", "first"]]) {
    const profile = join(base, agent);
    const pathBoundLogin = preparePathBoundLogin("acp_minimax_code", {
      profile_key: `agents/${agent}/conversation/room/acp_minimax_code/ambient`,
      credential_source: "host_login", env: {}, files: [],
      profile_env: { MINIMAX_DATA_DIR: ".minimax", MAVIS_DATA_DIR: ".minimax" },
      login_link: { path_bound_login: "minimax-code-v1" },
    }, profile, login);
    const plan = buildStrictNamespaceCommand({
      command: "/bin/sh", args: ["-ec", `
        test "$MINIMAX_DATA_DIR" = "$1/.minimax"
        test ! -e "$1/other"
        cd "$MINIMAX_DATA_DIR"
        test "$(cat session 2>/dev/null || true)" = "$2"
        echo "$3" > session
        cd auth/prod/en/mcode-public
        test ! -e auth.lock
        touch auth.lock
        for file in auth.json auth-state.json; do
          test "$(cat "$file")" = synthetic
          if (echo changed > "$file") 2>/dev/null; then exit 1; fi
        done
      `, "check", login, previous, agent],
      cwd, home: mkdtempSync(join(base, "home-")), binds: [], pathBoundLogin, env: pathBoundLogin.env,
      isolation: { sandbox_mode: "read_only", egress_profile: "none" },
    });
    const result = spawnSync(plan.command, plan.args, {
      env: { ...plan.env, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe", "pipe"], encoding: "utf8",
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.deepEqual(readdirSync(join(profile, ".minimax/auth")), []);
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}
