import { mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * What a test may know of the machine it runs on. A list of what stays, not of what goes: a daemon test often runs
 * inside a Run or beside a live daemon, and a variable nobody thought to remove (its config directory, install root,
 * tool bridge or a vendor's login) is how a test reaches that daemon's files.
 */
const KEPT = new RegExp(`^(?:${[
  "PATH", "SHELL", "USER", "LOGNAME", "LANG", "LC_\\w+", "TZ", "TERM", "COLORTERM", "NO_COLOR", "FORCE_COLOR", "TMPDIR", "TMP", "TEMP", "CI",
  // Windows cannot start a program without these.
  "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE",
  // What `isolateGit.ts` set for the whole run; whatever else the machine tells Git is gone.
  "GIT_CONFIG_NOSYSTEM", "GIT_ATTR_NOSYSTEM", "GIT_TEMPLATE_DIR", "GIT_CEILING_DIRECTORIES",
  // The test runner and its workers.
  "NODE_\\w+", "VITEST\\w*", "TEST", "PROD", "DEV", "MODE", "SSR", "BASE_URL",
  // What this package's tests ask the person running them for, by name.
  "SOURCE_EXECUTION_\\w+", "SOURCE_COLLECTION_EVIDENCE", "PERSONAL_READONLY_OS", "CHROMIUM_EXECUTABLE",
].join("|")})$`, "i");

/** The operating system's own session, which the opted-in containment tests start their units in. */
const OS_SESSION = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export function isolatedEnvironment(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const session = env.SOURCE_EXECUTION_OS_SMOKE === "1" ? OS_SESSION : [];
  const kept = Object.entries(env).filter(([key]) => KEPT.test(key) || session.includes(key));
  return { ...Object.fromEntries(kept), HOME: home, USERPROFILE: home };
}

/** Vitest setup: this file's worker gets its own empty home, which is also where an unset daemon config directory falls. */
const home = mkdtempSync(join(process.env.VITEST_HOMES!, "home-"));
const isolated = isolatedEnvironment(process.env, home);
for (const key of Object.keys(process.env)) if (!(key in isolated)) delete process.env[key];
Object.assign(process.env, isolated);
if (homedir() !== home) throw new Error("Daemon tests need a worker process of their own: this one still sees the real home directory (vitest pool must be 'forks')");
