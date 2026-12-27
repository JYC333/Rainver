import { describe, expect, it } from "vitest";
import { HostDaemonFrameSchema, HostServerFrameSchema, isOfficialLoginPrompt, isOfficialLoginUrl, looksLikeLoginAddress, loopbackLoginOf, loopbackReturnPath, normalizeLoginCode, supportsGuidedLogin } from "../src/index.js";

describe("guided login contract", () => {
  it("offers only the vendors' own https pages", () => {
    expect(isOfficialLoginUrl("codex_cli", "https://auth.openai.com/codex/device")).toBe(true);
    expect(isOfficialLoginUrl("claude_code", "https://claude.com/cai/oauth/authorize?state=x")).toBe(true);
    for (const url of [
      "http://auth.openai.com/codex/device", "https://auth.openai.com.evil.test/", "https://x@auth.openai.com/",
      "https://auth.openai.com:8443/", "javascript:alert(1)", "https://claude.com/", "",
    ]) expect(isOfficialLoginUrl("codex_cli", url), url).toBe(false);
    expect(supportsGuidedLogin("opencode")).toBe(false);
    expect(supportsGuidedLogin("toString")).toBe(false);
  });

  it("judges every link a prompt offers", () => {
    const official = "https://claude.com/cai/oauth/authorize?code=true";
    const prompt = (url: string | null, loopback_url: string | null) => ({ kind: "authorize" as const, url, accepts_code: true, loopback_url, loopback_port: null });
    expect(isOfficialLoginPrompt("claude_code", prompt(official, null))).toBe(true);
    for (const bad of [prompt(official, "https://evil.test/"), prompt("https://evil.test/", official), prompt(null, null)]) {
      expect(isOfficialLoginPrompt("claude_code", bad)).toBe(false);
    }
    expect(isOfficialLoginPrompt("opencode", prompt(official, null))).toBe(false);
  });

  it("takes back only the address this authorization returned to", () => {
    const page = (redirect: string, state = "&state=S") => `https://auth.openai.com/oauth/authorize?redirect_uri=${encodeURIComponent(redirect)}${state}`;
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      const login = loopbackLoginOf(page(`http://${host}:1455/auth/callback`))!;
      expect(login).toEqual({ hostname: host, port: 1455, pathname: "/auth/callback", state: "S" });
      expect(loopbackReturnPath(login, ` http://${host}:1455/auth/callback?code=c&state=S\n`)).toBe("/auth/callback?code=c&state=S");
      // The vendor may also return a refusal, which the waiting login reports itself.
      expect(loopbackReturnPath(login, `http://${host}:1455/auth/callback?error=access_denied&state=S`)).not.toBeNull();
      for (const other of ["127.0.0.1", "localhost", "[::1]", "127.0.0.2", "evil.test"].filter((name) => name !== host)) {
        expect(loopbackReturnPath(login, `http://${other}:1455/auth/callback?code=c&state=S`), `${other} for ${host}`).toBeNull();
      }
    }
    for (const redirect of ["https://127.0.0.1:1/x", "http://127.0.0.2:1/x", "http://evil.test/x", "http://u@127.0.0.1:1/x", "not a url"]) {
      expect(loopbackLoginOf(page(redirect)), redirect).toBeNull();
    }
    const stateless = loopbackLoginOf(page("http://127.0.0.1:1455/cb", ""))!;
    expect(loopbackReturnPath(stateless, "http://127.0.0.1:1455/cb?code=c")).toBe("/cb?code=c");
  });

  it("accepts one printable line as a login code", () => {
    expect(normalizeLoginCode(" abc#def \n")).toBe("abc#def");
    for (const code of ["", "ab", "abcd\nefgh", "abcd\u001b[A", "a b c d"]) expect(normalizeLoginCode(code)).toBeNull();
  });

  it("tells an address from a code", () => {
    for (const address of [" http://localhost:1/cb?code=c", "https://platform.claude.com/oauth/code/callback?code=c", "localhost:4100/callback?code=c", "127.0.0.1/cb", "[::1]:1/cb", "javascript://x"]) {
      expect(looksLikeLoginAddress(address), address).toBe(true);
    }
    for (const code of ["abc#def", "localhostcode#state", "a:b#c", "127.0.0.10", ""]) expect(looksLikeLoginAddress(code), code).toBe(false);
  });

  it("keeps the terminal login's frames valid in both directions", () => {
    const open = { type: "login_open", session_id: "s", runtime_key: "codex_cli", installation: "own", login: null };
    for (const extra of [{}, { login_action: "logout" }, { login_action: "guided", guided_flow: "browser" }]) {
      expect(HostServerFrameSchema.safeParse({ ...open, ...extra }).success).toBe(true);
    }
    expect(HostServerFrameSchema.safeParse({ ...open, login_action: "shell" }).success).toBe(false);
    expect(HostDaemonFrameSchema.safeParse({ type: "login_exit", session_id: "s", exit_code: 0, logged_in: true }).success).toBe(true);
    expect(HostDaemonFrameSchema.safeParse({ type: "login_prompt", session_id: "s", prompt: { kind: "device_code", url: "https://auth.openai.com/codex/device", user_code: "ABCD-12345" } }).success).toBe(true);
  });
});
