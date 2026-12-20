import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { holdClaudeAccess, prepareClaudeLogin } from "../src/claudeLogin.js";

describe.runIf(process.platform !== "win32")("Claude native login preparation", () => {
  let root: string;
  let storage: string;
  let credential: string;
  let executable: string;
  let invocations: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "claude-login-test-"));
    storage = join(root, ".claude");
    credential = join(storage, ".credentials.json");
    executable = join(root, "claude");
    invocations = join(root, "invocations");
    await mkdir(storage);
    await writeFile(invocations, "");
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function saveLogin(accessMs: number, refreshMs = 3_600_000) {
    await writeFile(credential, JSON.stringify({ claudeAiOauth: {
      accessToken: "fixture-access", expiresAt: Date.now() + accessMs,
      refreshToken: "fixture-refresh", refreshTokenExpiresAt: Date.now() + refreshMs,
    } }));
  }

  async function installFixture(outcome: "rotate" | "reject" | "http_400" | "http_401" | "unavailable") {
    await writeFile(executable, `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const store = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
if (store !== ${JSON.stringify(storage)} || process.env.HOME !== process.cwd()
    || process.env.CLAUDE_CONFIG_DIR !== process.cwd()
    || process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN || process.env.RAINVER_TOOL_TOKEN
    || JSON.stringify(args.slice(4)) !== JSON.stringify(["auth", "status", "--json"])
    || args[0] !== "--setting-sources" || args[1] !== "" || args[2] !== "--debug-file") process.exit(42);
fs.appendFileSync(${JSON.stringify(invocations)}, "auth status\\n");
const outcome = ${JSON.stringify(outcome)};
if (outcome === "rotate") {
  const file = path.join(store, ".credentials.json");
  const next = JSON.parse(fs.readFileSync(file));
  next.claudeAiOauth.accessToken = "fixture-rotated";
  next.claudeAiOauth.expiresAt = Date.now() + 28_800_000;
  fs.writeFileSync(file + ".tmp", JSON.stringify(next));
  fs.renameSync(file + ".tmp", file);
} else {
  const status = outcome === "http_401" ? 401 : outcome === "unavailable" ? 503 : 400;
  const detail = outcome === "reject" ? " invalid_grant" : "";
  fs.writeFileSync(args[3], "OAuth refresh failed (expected): Request failed with status code " + status + detail + " private-vendor-detail");
}
console.log(JSON.stringify({ loggedIn: true }));
`, { mode: 0o700 });
  }

  it("uses the native command once for concurrent launches and observes its atomic write", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-ambient-api-key");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "test-ambient-oauth");
    vi.stubEnv("RAINVER_TOOL_TOKEN", "test-ambient-run-tool");
    await saveLogin(-1000);
    await installFixture("rotate");
    await expect(Promise.all([
      prepareClaudeLogin(storage, executable), prepareClaudeLogin(storage, executable),
    ])).resolves.toEqual(["ready", "ready"]);
    expect(await readFile(invocations, "utf8")).toBe("auth status\n");
    expect(JSON.parse(await readFile(credential, "utf8")).claudeAiOauth.accessToken).toBe("fixture-rotated");
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("ready");
    expect(await readFile(invocations, "utf8")).toBe("auth status\n");
  });

  it.runIf(process.platform === "linux")("rotates access during overlapping sandbox runs and releases the last mount", async () => {
    await installFixture("rotate");
    await saveLogin(301_000);
    const acquire = () => holdClaudeAccess(storage, executable, () => {});
    const [first, second] = await Promise.all([acquire(), acquire()]);
    const file = join(second.directory, ".credentials.json");
    const access = async () => JSON.parse(await readFile(file, "utf8")).claudeAiOauth;
    await first.release();
    try {
      expect(await access()).toEqual({ accessToken: "fixture-access", expiresAt: expect.any(Number) });
      await vi.waitFor(async () => expect((await access()).accessToken).toBe("fixture-rotated"), { timeout: 5000 });
      expect(await readFile(invocations, "utf8")).toBe("auth status\n");
      expect(JSON.parse(await readFile(credential, "utf8")).claudeAiOauth.refreshToken).toBe("fixture-refresh");
    } finally {
      await second.release();
    }
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("renews before expiry so a sandbox can start on the new inode", async () => {
    await saveLogin(120_000);
    await installFixture("rotate");
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("ready");
    expect(await readFile(invocations, "utf8")).toBe("auth status\n");
  });

  it("skips the helper for a fresh login and for a missing or locally expired grant", async () => {
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("login_required");
    await saveLogin(-1000, -1000);
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("login_required");
    await saveLogin(600_000);
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("ready");
    expect(await readFile(invocations, "utf8")).toBe("");
  });

  it.each([
    ["reject", "login_required"],
    ["http_400", "login_refresh_unavailable"],
    ["http_401", "login_refresh_unavailable"],
    ["unavailable", "login_refresh_unavailable"],
  ] as const)("distinguishes %s from a successful renewal despite loggedIn=true", async (outcome, expected) => {
    await saveLogin(-1000);
    await installFixture(outcome);
    const report = vi.fn();
    await expect(prepareClaudeLogin(storage, executable, report)).resolves.toBe(expected);
    expect(report).toHaveBeenCalled();
    expect(JSON.stringify(report.mock.calls)).not.toMatch(/private-vendor-detail|fixture-(access|refresh)/);
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe(expected);
    expect(await readFile(invocations, "utf8")).toBe("auth status\n");
    await saveLogin(3_600_000);
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("ready");
  });

  it("can still use a valid access token during a transient renewal failure", async () => {
    await saveLogin(120_000);
    await installFixture("unavailable");
    await expect(prepareClaudeLogin(storage, executable)).resolves.toBe("ready");
    expect(await readFile(invocations, "utf8")).toBe("auth status\n");
  });
});
