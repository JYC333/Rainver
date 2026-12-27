import { describe, expect, it, vi } from "vitest";
import { Response } from "undici";
import { envForNetworkProfile, fetchWithNetworkProfile, networkProfileRoute, type ResolvedNetworkProfile, shouldBypassProxy, validateNetworkProfileInput } from "../src/modules/networkProfiles/transport.js";
import { providerRouteDestination } from "../src/modules/retrieval/egress/egressPolicy.js";
import { isSendFenceVerdict, ProviderSendRefusedError } from "../src/modules/providers/invocation/invocation.js";
import { JobEffectLeaseLost } from "../src/modules/jobs/effectAuthority.js";
import { HttpError } from "../src/modules/routeUtils/common.js";

describe("networkProfiles", () => {
  function profile(overrides: Partial<ResolvedNetworkProfile> = {}): ResolvedNetworkProfile {
    return {
      id: "network-1",
      space_id: "space-1",
      name: "Local proxy",
      mode: "http_proxy",
      proxy_url: "http://127.0.0.1:7890",
      no_proxy: "localhost,127.0.0.1,::1,.internal",
      enabled: true,
      ...overrides,
    };
  }

  describe("network profile transport", () => {
    it("validates HTTP proxy profiles and rejects credential-bearing or socks URLs", () => {
      expect(validateNetworkProfileInput({
        mode: "http_proxy",
        proxy_url: "http://127.0.0.1:7890",
      })).toMatchObject({
        mode: "http_proxy",
        proxy_url: "http://127.0.0.1:7890",
      });

      expect(() => validateNetworkProfileInput({
        mode: "http_proxy",
        proxy_url: "socks5://127.0.0.1:7891",
      })).toThrow("http:// or https://");

      expect(() => validateNetworkProfileInput({
        mode: "http_proxy",
        proxy_url: "http://user:pass@proxy.example.com:8080",
      })).toThrow("must not contain credentials");
    });

    it("turns enabled HTTP proxy profiles into safe CLI proxy env", () => {
      expect(envForNetworkProfile(profile())).toMatchObject({
        HTTP_PROXY: "http://127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:7890",
        ALL_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1,::1,.internal",
        http_proxy: "http://127.0.0.1:7890",
      });

      expect(envForNetworkProfile(profile({ enabled: false }))).toEqual({});
      expect(envForNetworkProfile(profile({ mode: "direct", proxy_url: null }))).toEqual({});
    });

    it("reuses a dispatcher across wrappers for the same proxy URL", async () => {
      const fetchMock = vi.fn<typeof import("undici").fetch>(async () => new Response("ok"));
      const target = "https://llm.example/v1";
      await fetchWithNetworkProfile(profile(), fetchMock)(target);
      await fetchWithNetworkProfile(profile({ id: "network-2" }), fetchMock)(target);
      await fetchWithNetworkProfile(profile({ proxy_url: "http://127.0.0.1:7891" }), fetchMock)(target);

      const dispatchers = fetchMock.mock.calls.map(([, init]) => init?.dispatcher);
      expect(dispatchers).toHaveLength(3);
      expect(dispatchers[0]).toBeDefined();
      expect(dispatchers[1]).toBe(dispatchers[0]);
      expect(dispatchers[2]).not.toBe(dispatchers[0]);
    });

    it("routes a fetch exactly as a send gate judges it: the proxy unless NO_PROXY or no proxy applies", async () => {
      const fetchMock = vi.fn<typeof import("undici").fetch>(async () => new Response("ok"));
      const { Agent, ProxyAgent } = await import("undici");
      {
        const cases: Array<[ResolvedNetworkProfile | null, string, "direct" | "proxy"]> = [
          [profile(), "http://127.0.0.1:11434/v1/chat/completions", "direct"],
          [profile({ no_proxy: null }), "http://127.0.0.1:11434/v1/chat/completions", "proxy"],
          [profile({ no_proxy: "127.0.0.1:9999" }), "http://127.0.0.1:11434/v1", "proxy"],
          [profile({ no_proxy: "*" }), "https://api.example.com/v1", "direct"],
          [profile({ enabled: false, no_proxy: null }), "http://10.0.0.5/v1", "direct"],
          [profile({ mode: "direct", proxy_url: null, no_proxy: null }), "http://10.0.0.5/v1", "direct"],
          [null, "http://10.0.0.5/v1", "direct"],
        ];
        for (const [value, url, route] of cases) {
          fetchMock.mockClear();
          expect(networkProfileRoute(value, url)).toBe(route);
          await fetchWithNetworkProfile(value, fetchMock)(url);
          // The transport took the route the gate read, on a dispatcher it names: the profile's proxy, or an
          // explicit direct connection — never the process's global dispatcher an environment proxy may replace.
          expect(fetchMock.mock.calls.length).toBe(1);
          const dispatcher = fetchMock.mock.calls[0]![1]?.dispatcher;
          expect(dispatcher, `${route} ${url}`).toBeInstanceOf(route === "proxy" ? ProxyAgent : Agent);
        }
      }
    });

    it("judges a proxied send external whatever local address it names; a direct one by its Provider", () => {
      const local = { space_id: "space-1", provider_type: "openai", base_url: "http://127.0.0.1:11434/v1", config_json: { deployment: "trusted_local" }, model: "llama3" };
      expect(providerRouteDestination(local, "space-1", "direct")).toBe("local_provider");
      expect(providerRouteDestination(local, "space-1", "proxy")).toBe("external_provider");
      expect(providerRouteDestination({ ...local, base_url: "https://api.example.com/v1" }, "space-1", "direct")).toBe("external_provider");
    });

    it("records only an authorization verdict as a refused send; an undecided admission keeps its cause and is transient", () => {
      const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01", severity: "ERROR" });
      expect(isSendFenceVerdict(new HttpError(403, "refused"))).toBe(true);
      expect(isSendFenceVerdict(new HttpError(409, "changed"))).toBe(true);
      expect(isSendFenceVerdict(new JobEffectLeaseLost())).toBe(true);
      expect(isSendFenceVerdict(deadlock)).toBe(false);
      expect(isSendFenceVerdict(new HttpError(503, "unavailable"))).toBe(false);
      expect(isSendFenceVerdict(new TypeError("defect"))).toBe(false);
      const undecided = new ProviderSendRefusedError("provider_send_admission_failed", "could not decide", deadlock);
      expect(undecided).toMatchObject({ code: "provider_send_admission_failed", statusCode: 503, refusal: deadlock, resilience: { failure_class: "transient", actions: ["fail"] } });
      expect(new ProviderSendRefusedError("provider_send_refused", "refused", new HttpError(404, "gone"))).toMatchObject({ statusCode: 404, resilience: { failure_class: "permanent" } });
    });

    it("limits a port-qualified no_proxy entry to the matching port", () => {
      expect(shouldBypassProxy("https://llm.example/v1", "llm.example:8443")).toBe(false);
      expect(shouldBypassProxy("https://llm.example:8443/v1", "llm.example:8443")).toBe(true);
      expect(shouldBypassProxy("https://llm.example/v1", ".example:443")).toBe(true);
      expect(shouldBypassProxy("http://llm.example/v1", "https://llm.example:443")).toBe(false);
      expect(shouldBypassProxy("https://llm.example/v1", "https://llm.example:443")).toBe(true);
      expect(shouldBypassProxy("http://[::1]:8080/v1", "[::1]:8081")).toBe(false);
      expect(shouldBypassProxy("http://[::1]:8080/v1", "[::1]:8080")).toBe(true);
      expect(shouldBypassProxy("http://[::1]:8080/v1", "::1")).toBe(true);
    });

    it("matches no_proxy exact hosts, ports, suffixes, and wildcard", () => {
      expect(shouldBypassProxy("http://localhost:3000/api", "localhost")).toBe(true);
      expect(shouldBypassProxy("http://127.0.0.1:11434/api", "127.0.0.1")).toBe(true);
      expect(shouldBypassProxy("https://api.internal/v1", ".internal")).toBe(true);
      expect(shouldBypassProxy("https://api.example.com/v1", "*.example.com")).toBe(true);
      expect(shouldBypassProxy("https://api.openai.com/v1", "*")).toBe(true);
      expect(shouldBypassProxy("https://api.openai.com/v1", "localhost,.internal")).toBe(false);
    });
  });
});

// The settings routes' owner/admin gate (a member is refused 403, a non-member 404) is the shared read's own,
// checked on real PostgreSQL route-for-route against the personal Assistant's read (`personReadsDb.suite.ts`).
