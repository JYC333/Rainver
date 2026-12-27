import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managedCliEntry, parseClaudeOAuthUsage, probeUsage, quotaFromRateLimitsResult, quotaFromRefusal } from "../src/usageProbe.js";
import { managedToolHome } from "../src/tools.js";

/**
 * A subscription's remaining quota is read on the host (ADR 0016 §7). The
 * credential does not leave the copy. These pin the two shapes that arrive
 * and the one thing that must never happen: a token in the answer.
 */
describe("parsing what a vendor reports about a subscription", () => {
  it("reads Claude's five-hour and seven-day windows", () => {
    const quota = parseClaudeOAuthUsage({
      five_hour: { utilization: 61.4, resets_at: "2026-09-08T12:00:00.000Z" },
      seven_day: { utilization: 18, resets_at: "2026-09-12T00:00:00.000Z" },
    });
    expect(quota).toMatchObject({ available: true, session_pct: 61, week_pct: 18 });
    expect(quota.session_resets).toBe("Resets 2026-09-08T12:00:00.000Z");
  });

  it("reports Claude as unavailable rather than guessing when no window is present", () => {
    expect(parseClaudeOAuthUsage({ five_hour: {} })).toMatchObject({ available: false, session_pct: null });
  });

  it("puts Codex's windows in the right places by their durations, not their order", () => {
    // `primary`/`secondary` do not say which is the session and which the
    // week, and the order has changed between Codex versions. Reading them
    // positionally reported a week's usage as the session's.
    const quota = quotaFromRateLimitsResult({
      rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: 10_080, resetsAt: 1_800_000_000 },
        secondary: { usedPercent: 77, windowDurationMins: 300, resetsAt: 1_700_000_000 },
      },
    });
    expect(quota).toMatchObject({ available: true, session_pct: 77, week_pct: 12 });
  });

  it("recovers the numbers from the refusal an over-limit account gets", () => {
    // The accounts whose quota matters most are exactly the ones whose
    // rate-limit call is refused; reading only successful results reported
    // them as unavailable.
    const quota = quotaFromRefusal(
      'stream error: unexpected status 429 Too Many Requests: body={"rate_limit":{"primary_window":{"used_percent":100,"limit_window_seconds":18000,"reset_at":1700000000},"secondary_window":{"used_percent":40,"limit_window_seconds":604800}}}',
    );
    expect(quota).toMatchObject({ available: true, session_pct: 100, week_pct: 40 });
  });

  it("returns an empty quota rather than throwing on a refusal that carries no body", () => {
    expect(quotaFromRefusal("connection reset")).toMatchObject({ available: false, error: null });
  });
});

describe("which program the probe enters", () => {
  // A managed copy launches its ACP adapter for a Run and its vendor CLI for
  // everything else. The probe wants the second: asking `codex-acp` for an
  // app-server answers `-32600 Invalid request`, which read as a timeout.
  const codexManifest = {
    runtime_key: "codex_cli",
    version: "1.10.0",
    command: "/usr/local/bin/node",
    args: ["/tools/codex_cli/1.10.0/node_modules/@agentclientprotocol/codex-acp/dist/index.js"],
    entry_args: ["/tools/codex_cli/1.10.0/node_modules/@agentclientprotocol/codex-acp/dist/index.js"],
    env: {},
    home: "/managed-state/codex_cli/home",
    login_command: [
      "/usr/local/bin/node",
      "/tools/codex_cli/1.10.0/node_modules/@openai/codex/bin/codex.js",
      "login",
      "--device-auth",
    ],
    login: {
      command: ["codex", "login", "--device-auth"],
    },
    installed_at: "2026-09-08T13:27:20.849Z",
  } as const;

  it("enters the vendor CLI, never the ACP adapter it launches for a Run", () => {
    const entry = managedCliEntry(codexManifest as never);
    expect(entry).toEqual({
      command: "/usr/local/bin/node",
      args: ["/tools/codex_cli/1.10.0/node_modules/@openai/codex/bin/codex.js"],
    });
    expect(entry?.args).not.toContain(codexManifest.entry_args[0]);
  });

  it("drops exactly the subcommand the login spec carries, whatever names the CLI", () => {
    // Claude names its CLI in one element and its subcommand in one more.
    expect(managedCliEntry({
      ...codexManifest,
      login_command: ["/tools/claude/claude", "/login"],
      login: { command: ["claude", "/login"] },
    } as never)).toEqual({ command: "/tools/claude/claude", args: [] });
  });

  it("refuses rather than guesses when the copy records no login command", () => {
    expect(managedCliEntry({ ...codexManifest, login_command: null } as never)).toBeNull();
  });
});

describe("probing one copy on this host", () => {
  let configDir: string;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "rainver-usage-"));
    process.env.RAINVER_HOST_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    delete process.env.RAINVER_HOST_CONFIG_DIR;
    vi.unstubAllGlobals();
    await rm(configDir, { recursive: true, force: true });
  });

  async function installClaude(credentials: unknown): Promise<void> {
    const tree = join(configDir, "tools", "claude_code", "1.0.0");
    const home = managedToolHome("claude_code");
    await mkdir(tree, { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(tree, "manifest.json"), JSON.stringify({
      runtime_key: "claude_code", version: "1.0.0", command: "/bin/true", args: [], env: {},
      home, login_command: null, login: null, installed_at: "",
    }));
    await writeFile(join(home, ".claude", ".credentials.json"), JSON.stringify(credentials));
  }

  it("holds a rejected expired token until an explicit check or native rotation", async () => {
    const frame = { runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 3 };
    const save = (token: string) => installClaude({ claudeAiOauth: { accessToken: token, expiresAt: 1, refreshToken: "fixture" } });
    await save("first");
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const waiting = { available: false, error: "Claude usage updates the next time Claude runs." };
    await expect(probeUsage(frame)).resolves.toMatchObject(waiting);
    await expect(probeUsage(frame)).resolves.toMatchObject(waiting);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(probeUsage({ ...frame, force: true })).resolves.toMatchObject(waiting);
    await save("second");
    fetchMock.mockImplementationOnce(async () => Response.json({ error: { message: "Access revoked" } }, { status: 401 }));
    await expect(probeUsage(frame)).resolves.toMatchObject({ error: expect.stringContaining("log in again") });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("distinguishes a temporarily unreadable Claude store from a missing login", async () => {
    await installClaude({});
    await writeFile(join(managedToolHome("claude_code"), ".claude", ".credentials.json"), "{private malformed data");
    await expect(probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 3 }))
      .resolves.toMatchObject({ available: false, error: "Claude credentials could not be read. Retry in a moment." });
  });

  describe.runIf(process.platform === "linux")("Cursor's selected Linux CLI login", () => {
    const frame = {
      runtime_key: "acp_cursor", installation: "managed:1.0.0", login: null, timeout_seconds: 5,
      // A fixture path distinct from Cursor's default pins use of the supplied state boundary.
      state: { env: {}, home_subdir: ".fixture-config", credential_file: "cursor/fixture-auth.json" },
    };

    async function installCursor(expiresIn = 3600) {
      const tree = join(configDir, "tools", frame.runtime_key, "1.0.0");
      const home = managedToolHome(frame.runtime_key);
      const auth = join(home, frame.state.home_subdir, frame.state.credential_file);
      const payload = Buffer.from(JSON.stringify({ sub: "issuer|user_fixture", exp: Date.now() / 1000 + expiresIn })).toString("base64url");
      const token = `fixture.${payload}.signature`;
      await mkdir(tree, { recursive: true });
      await mkdir(join(home, frame.state.home_subdir, "cursor"), { recursive: true });
      await writeFile(join(tree, "manifest.json"), JSON.stringify({
        runtime_key: frame.runtime_key, version: "1.0.0", command: "/bin/true", args: [], env: {},
        home, login_command: null, login: null, installed_at: "",
      }));
      await writeFile(auth, JSON.stringify({ accessToken: token, refreshToken: "private-refresh" }));
      return { auth, token };
    }

    it("requests the fixed endpoint without redirects and reports the monthly meter", async () => {
      const { token } = await installCursor();
      const fetchMock = vi.fn().mockResolvedValue(Response.json({
        individualUsage: { plan: { totalPercentUsed: 124.6 } },
        billingCycleEnd: "2099-12-01T00:00:00Z", ignored: token,
      }));
      vi.stubGlobal("fetch", fetchMock);

      const quota = await probeUsage(frame);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://cursor.com/api/usage-summary", expect.objectContaining({
        redirect: "error",
        headers: { Accept: "application/json", Cookie: `WorkosCursorSessionToken=user_fixture%3A%3A${token}` },
      }));
      expect(quota).toMatchObject({ available: true, session_pct: null, week_pct: null, windows: [
        { id: "cursor_billing_cycle", scope: "account", used_pct: 125, resets: "Resets 2099-12-01T00:00:00.000Z" },
      ] });
      expect(JSON.stringify(quota)).not.toContain(token);
    });

    it("reports Cursor's own models and the others apart where the plan meters them apart", async () => {
      await installCursor();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
        individualUsage: { plan: { totalPercentUsed: 40, autoPercentUsed: 12.4, apiPercentUsed: 91 } }, billingCycleEnd: "2099-12-01T00:00:00Z",
      })));
      expect((await probeUsage(frame)).windows?.map(window => [window.id, window.scope, window.used_pct])).toEqual([
        ["cursor_billing_cycle", "account", 40], ["cursor_own_models", "family", 12], ["cursor_other_models", "family", 91],
      ]);
    });

    it("takes the start from each summary and never reuses an earlier cycle", async () => {
      await installCursor();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      for (const billingCycleStart of ["2020-02-01T03:00:00+03:00", undefined, "invalid", "2021-01-01T00:00:00", "2100-01-01T00:00:00Z"]) {
        fetchMock.mockResolvedValueOnce(Response.json({
          individualUsage: { plan: { totalPercentUsed: 44 } },
          billingCycleStart, billingCycleEnd: "2099-12-01T00:00:00Z",
        }));
        const window = (await probeUsage(frame)).windows?.[0];
        expect(window?.starts_at).toBe(billingCycleStart?.startsWith("2020") ? "2020-02-01T00:00:00.000Z" : undefined);
        expect(window?.resets).toBe("Resets 2099-12-01T00:00:00.000Z");
      }
    });

    it.each([
      { plan: { used: 0, limit: 100 }, expected: 0 },
      { plan: { used: 17, limit: 0 }, expected: null },
      { plan: { limit: 100, autoPercentUsed: 0 }, expected: null },
    ])("only reports measured plan usage for $plan", async ({ plan, expected }) => {
      await installCursor();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
        individualUsage: { plan, overall: { used: 175, limit: 200 }, onDemand: { used: 150, limit: 100 } },
        teamUsage: { pooled: { used: 4, limit: 100 } },
      })));
      const quota = await probeUsage(frame);
      if (expected === null) {
        expect(quota).toMatchObject({ available: false, error: expect.stringContaining("did not report") });
      } else {
        expect(quota).toMatchObject({ available: true, windows: [{ used_pct: expected, resets: null }] });
      }
    });

    it.each([-10, 30])("makes no request when the access token expires in %s seconds", async expiresIn => {
      await installCursor(expiresIn);
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      expect(await probeUsage(frame)).toMatchObject({ available: false, error: expect.stringContaining("temporarily unavailable") });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not publish an ended cycle as a fresh measurement", async () => {
      await installCursor();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({
        individualUsage: { plan: { used: 99, limit: 100 } },
        billingCycleEnd: "2020-01-01T00:00:00Z",
      })));
      expect(await probeUsage(frame)).toMatchObject({
        available: false, error: expect.stringContaining("already ended"),
      });
    });

    it("discards a measurement if the installation changes login during the request", async () => {
      const { auth } = await installCursor();
      vi.stubGlobal("fetch", vi.fn(async () => {
        await writeFile(auth, "{}");
        return Response.json({ individualUsage: { plan: { totalPercentUsed: 23 } } });
      }));
      expect(await probeUsage(frame)).toMatchObject({ available: false, account: null, error: expect.stringContaining("login changed") });
    });

    it("keeps failures private and never tries a second login", async () => {
      const { token } = await installCursor();
      const fetchMock = vi.fn().mockRejectedValue(new Error(token));
      vi.stubGlobal("fetch", fetchMock);
      expect(await probeUsage(frame)).toMatchObject({
        available: false, error: "Cursor usage API was unreachable or returned an unreadable response.",
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  it("reports a copy that cannot start without naming this host's paths", async () => {
    const tree = join(configDir, "tools", "codex_cli", "1.0.0");
    await mkdir(tree, { recursive: true });
    await writeFile(join(tree, "manifest.json"), JSON.stringify({
      runtime_key: "codex_cli", version: "1.0.0", command: "/bin/true", args: [], env: {},
      home: join(configDir, "codex-home"),
      // A managed binary that has gone missing: Node's spawn error names it by absolute path.
      login_command: [join(configDir, "missing", "codex"), "login", "--device-auth"],
      login: { command: ["codex", "login", "--device-auth"] },
      installed_at: "",
    }));

    const quota = await probeUsage({ runtime_key: "codex_cli", installation: "managed:1.0.0", login: null, timeout_seconds: 5 });

    expect(quota).toMatchObject({ available: false });
    expect(quota.error).toMatch(/could not be started/);
    expect(quota.error).not.toContain(configDir);
    expect(quota.error?.length ?? 0).toBeLessThanOrEqual(512);
  });

  it("reads the copy's own login and answers with numbers only", async () => {
    await installClaude({ claudeAiOauth: { accessToken: "secret-token", expiresAt: Date.now() + 3_600_000, scopes: ["user:profile"] } });
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ five_hour: { utilization: 50, resets_at: null } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const quota = await probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 10 });

    expect(quota).toMatchObject({ available: true, session_pct: 50 });
    // The credential is spent here and never travels back.
    expect(JSON.stringify(quota)).not.toContain("secret-token");
    expect(fetchMock.mock.calls[0]?.[1]?.headers?.Authorization).toBe("Bearer secret-token");
  });

  it.each(["same", "account", "workspace", "missing"])("binds Codex quota to its own RPC identity: %s", async scenario => {
    const tree = join(configDir, "tools", "codex_cli", "1.0.0");
    await mkdir(tree, { recursive: true });
    const cli = join(tree, "fake-codex.cjs");
    await writeFile(cli, `
      const readline = require('node:readline');
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const msg = JSON.parse(line);
        if (!msg.id) return;
        if (msg.method === 'initialize' && msg.params.capabilities.experimentalApi !== true) throw new Error('Workspace routing requires experimentalApi');
        if (msg.method === 'account/read' && msg.params.refreshToken !== false) throw new Error('Identity reads must not request token refresh');
        const result = msg.id === 1 ? {} : msg.id === 2
          ? { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300 } } }
          : { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: ${JSON.stringify(scenario)} === 'missing' ? null : msg.id === 4 && ${JSON.stringify(scenario)} === 'account' ? 'other@example.test' : 'private@example.test', planType: 'pro' }, workspaceRouting: { chatgptAccountId: msg.id === 4 && ${JSON.stringify(scenario)} === 'workspace' ? 'workspace-b' : 'workspace-a', accountRoutingOverride: 'NO_CONSTRAINT', backendOrigin: 'https://chatgpt.com' } };
        process.stdout.write(JSON.stringify({ id: msg.id, result })+'\\n');
      });
    `);
    await writeFile(join(tree, "manifest.json"), JSON.stringify({ runtime_key: "codex_cli", version: "1.0.0", command: process.execPath, args: [cli], env: {},
      home: join(configDir, "codex-home"), login_command: [process.execPath, cli, "login", "--device-auth"], login: { command: ["codex", "login", "--device-auth"] }, installed_at: "" }));
    const result = await probeUsage({ runtime_key: "codex_cli", installation: "managed:1.0.0", login: null, timeout_seconds: 5 });
    if (scenario === "account" || scenario === "workspace") {
      expect(result).toMatchObject({ available: false, account: null });
      expect(result.error).toContain("account changed");
    } else {
      expect(result).toMatchObject({ available: true, session_pct: 42, error: null,
        account: scenario === "missing" ? null : { provider: "openai", product: "codex", identity_kind: "email" },
        account_display: scenario === "missing" ? null : { email: "private@example.test" } });
    }
    expect(JSON.stringify(result)).not.toMatch(/workspace-a|workspace-b/);
  });

  it("gives up on a response whose body never arrives within the budget it was given", async () => {
    await installClaude({ claudeAiOauth: { accessToken: "secret-token", expiresAt: Date.now() + 3_600_000, scopes: ["user:profile"] } });
    vi.useFakeTimers();
    try {
      // Headers arrive at once; the body never does. The control plane stops
      // waiting at the frame's budget, so the host has to as well — the
      // runtime key this probe holds would otherwise stay held until the HTTP
      // client's own multi-minute body timeout.
      let fetched: () => void = () => {};
      const fetchStarted = new Promise<void>((resolve) => { fetched = resolve; });
      const fetchMock = vi.fn((_url: string, init: { signal: AbortSignal }) => {
        fetched();
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => new Promise<never>((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted.")));
          }),
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const pending = probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 3 });
      await fetchStarted;
      await vi.advanceTimersByTimeAsync(3_000);
      const quota = await pending;

      expect(quota).toMatchObject({ available: false });
      expect(quota.error).toMatch(/did not answer in time/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds Claude quota to its authenticated profile without exposing its email or token", async () => {
    await installClaude({ claudeAiOauth: { accessToken: "secret-token", expiresAt: Date.now()+3600000 } });
    const fetchMock = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/profile')
      ? { account: { uuid: "person-a", email_address: "private@example.test" }, organization: { uuid: "org-a" } }
      : { five_hour: { utilization: 42, resets_at: null } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 5 });
    expect(result.account).toMatchObject({ provider: "anthropic", product: "claude" });
    expect(result.account?.account_id).toMatch(/^[a-f0-9]{64}$/);
    expect(result.account_display).toEqual({ email: "private@example.test" });
    expect(JSON.stringify(result)).not.toMatch(/secret-token|person-a|org-a/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("discards a measurement if the CLI login changes while its profile is being read", async () => {
    await installClaude({ claudeAiOauth: { accessToken: "old-token", expiresAt: Date.now()+3600000 } });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith('/profile')) await installClaude({ claudeAiOauth: { accessToken: "new-token", expiresAt: Date.now()+3600000 } });
      return new Response(JSON.stringify(url.endsWith('/profile') ? { account: { uuid: "person-a" }, organization: { uuid: "org-a" } } : { five_hour: { utilization: 99 } }), { status: 200 });
    }));
    const result = await probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 5 });
    expect(result).toMatchObject({ available: false, account: null });
    expect(result.error).toContain("login changed");
  });

  it("requires sign-in when the provider rejects access and the login cannot renew", async () => {
    await installClaude({ claudeAiOauth: { accessToken: "stale", expiresAt: Date.now() - 1_000, scopes: [] } });
    const fetchMock = vi.fn(async () => new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);

    const quota = await probeUsage({ runtime_key: "claude_code", installation: "managed:1.0.0", login: null, timeout_seconds: 10 });

    expect(quota).toMatchObject({ available: false });
    expect(quota.error).toMatch(/expired/);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("refuses a copy this host does not have rather than falling back to the machine's own", async () => {
    const quota = await probeUsage({ runtime_key: "claude_code", installation: "managed:9.9.9", login: null, timeout_seconds: 10 });
    expect(quota.error).toMatch(/does not have claude_code managed:9\.9\.9/);
  });

  it("never reads an installed MiniMax Code login, which has no declared quota reader", async () => {
    // A real managed copy with a login file: the probe must answer without
    // opening either, launching the CLI or reaching any network.
    const tree = join(configDir, "tools", "acp_minimax_code", "0.8.8");
    const home = managedToolHome("acp_minimax_code");
    const auth = join(home, ".minimax", "auth", "prod", "cn", "mcode-public");
    await mkdir(tree, { recursive: true });
    await mkdir(auth, { recursive: true });
    await writeFile(join(tree, "manifest.json"), JSON.stringify({
      runtime_key: "acp_minimax_code", version: "0.8.8", command: "/bin/false", args: [], env: {},
      home, login_command: null, login: null, installed_at: "",
    }));
    await writeFile(join(auth, "auth.json"), "{\"accessToken\":\"secret-token\"}");
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const quota = await probeUsage({ runtime_key: "acp_minimax_code", installation: "managed:0.8.8", login: null, timeout_seconds: 5,
      state: { env: { MINIMAX_DATA_DIR: ".minimax" }, home_subdir: ".minimax", credential_file: "auth.json", path_bound_login: "minimax-code-v1" } });
    expect(quota).toEqual({ available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null,
      error: "acp_minimax_code reports no subscription quota." });
    expect(JSON.stringify(quota)).not.toContain("secret-token");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("says a runtime has no subscription quota rather than launching it to find out", async () => {
    const quota = await probeUsage({ runtime_key: "opencode", installation: "own", login: null, timeout_seconds: 10 });
    expect(quota).toMatchObject({ available: false });
    expect(quota.error).toMatch(/no subscription quota/);
  });
});
