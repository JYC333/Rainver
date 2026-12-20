import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { setProviderProxyBaseUrlForProcess } from "../src/modules/providers/proxy/lease.js";
import { hostProviderProxyBaseUrl } from "../src/modules/runs/hostProviderProxyAddress.js";

// Where a host is told to reach the provider proxy. The Command Center shows
// this answer and a dispatched Run is handed it, so a wrong address is either
// a run that fails on someone's laptop or a lease token sent somewhere the
// instance never published (ADR 0008).

const paired = { provider_proxy_base_url: null, kind: "remote" };
const builtin = { provider_proxy_base_url: null, kind: "server" };

const config = (env: Record<string, string> = {}) =>
  loadConfig({ PUBLIC_BASE_URL: "http://space.example.com:8010", PROVIDER_PROXY_PORT: "8021", ...env });

// Files share a worker: the proxy addresses live in module state, so anything
// left here would follow whichever file runs next.
afterAll(() => {
  setProviderProxyBaseUrlForProcess(null, null);
});

describe("where a host reaches the provider proxy", () => {
  it("derives a paired host's address from PUBLIC_BASE_URL, never from what a daemon reports", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    // `http://server:8021` is the in-network listener a daemon reports; a
    // paired machine cannot resolve a Compose service name. Use the public
    // hostname with the proxy's own port instead of the control-plane port.
    expect(hostProviderProxyBaseUrl(paired, config())).toBe("http://space.example.com:8021");
  });

  it("uses the authenticated API path for an https control plane and does not relabel the plaintext listener", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const derived = hostProviderProxyBaseUrl(paired, config({ PUBLIC_BASE_URL: "https://space.example.com" }));
    expect(derived).toBe("https://space.example.com/api/v1/provider-proxy");
    expect(derived).not.toBe("https://space.example.com:8021");
    expect(derived).not.toBe("http://space.example.com:8021");
  });

  it("does not guess a same-origin path when the control plane is not at the origin root", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const pathful = config({ PUBLIC_BASE_URL: "https://space.example.com" });
    pathful.frontendUrl = "https://space.example.com/app";
    expect(hostProviderProxyBaseUrl(paired, pathful)).toBeNull();
    const embedded = config({ PUBLIC_BASE_URL: "https://space.example.com" });
    embedded.frontendUrl = "https://user:secret@space.example.com";
    expect(hostProviderProxyBaseUrl(paired, embedded)).toBeNull();
  });

  it("keeps the built-in host on the in-network listener even when an external address is published", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", "http://192.168.1.5:8021");
    // An address published for machines outside would take the lease token
    // off the internal network.
    expect(hostProviderProxyBaseUrl(builtin, config())).toBe("http://server:8021");
  });

  it("prefers an explicit per-host override, then the instance-wide setting", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", "https://proxy.instance.example/");
    // Configuration outranks derivation: an operator who published the proxy
    // elsewhere said so, and the trailing slash is normalized off so the
    // lease path concatenates cleanly.
    expect(hostProviderProxyBaseUrl({ ...paired, provider_proxy_base_url: "https://proxy.example.com/" }, config()))
      .toBe("https://proxy.example.com");
    expect(hostProviderProxyBaseUrl(paired, config())).toBe("https://proxy.instance.example");
  });

  it("does not invent a plaintext port when the proxy port is OS-assigned", () => {
    setProviderProxyBaseUrlForProcess("http://server:8021", null);
    const derived = hostProviderProxyBaseUrl(paired, loadConfig({ PUBLIC_BASE_URL: "http://space.example.com" }));
    expect(derived).toBe("http://space.example.com/api/v1/provider-proxy");
    expect(derived).not.toContain(":8021");
  });
});
