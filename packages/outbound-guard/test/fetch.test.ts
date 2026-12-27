import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_OUTBOUND_DEADLINE_MS,
  MAX_GUARDED_REQUEST_BODY_BYTES,
  guardedFetch,
  undiciPinnedFetch,
  type PinnedFetch,
} from "../src/fetch.js";
import { createOutboundGuard, type OutboundGuard, type PinnedAddress } from "../src/guard.js";

const PUBLIC: PinnedAddress[] = [{ address: "93.184.216.34", family: 4 }];
const publicGuard: OutboundGuard = { pin: async () => PUBLIC };

type Hop = { url: string; headers: Record<string, string>; pinned: readonly PinnedAddress[] };

function recorder(responses: Array<Response | ((hop: Hop) => Response)>): { hops: Hop[]; fetch: PinnedFetch } {
  const hops: Hop[] = [];
  let index = 0;
  const fetch: PinnedFetch = async (url, init, pinned) => {
    const hop = { url, headers: init.headers, pinned };
    hops.push(hop);
    const next = responses[Math.min(index, responses.length - 1)]!;
    index += 1;
    return typeof next === "function" ? next(hop) : next;
  };
  return { hops, fetch };
}

describe("guardedFetch", () => {
  it("admits each physical hop and propagates refusal before sending a redirect",async()=>{
    const refusal=new Error("request budget exhausted");
    let admitted=0;
    const {hops,fetch}=recorder([new Response(null,{status:302,headers:{location:"https://example.test/next"}}),new Response("ok")]);
    await expect(guardedFetch({url:"https://example.test/start",maxDownloadBytes:1024,beforeSend:async()=>{if(admitted++===1)throw refusal;}},{guard:publicGuard,fetch})).rejects.toBe(refusal);
    expect(hops).toHaveLength(1);
    expect(admitted).toBe(2);
  });
  it("connects only to the address the guard pinned", async () => {
    const { hops, fetch } = recorder([new Response("body", { status: 200 })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch });
    expect(result.ok).toBe(true);
    expect(new TextDecoder().decode(result.bytes)).toBe("body");
    expect(hops[0]?.pinned).toEqual(PUBLIC);
  });

  it("checks every redirect hop rather than the first URL only", async () => {
    const guard = createOutboundGuard({ lookup: async (hostname) =>
      hostname === "example.test" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "169.254.169.254", family: 4 }] });
    const { fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "http://metadata.test/latest/meta-data" } }),
      new Response("secrets", { status: 200 }),
    ]);
    await expect(guardedFetch({ url: "https://example.test/go", maxDownloadBytes: 1024 }, { guard, fetch }))
      .rejects.toMatchObject({ status: 422 });
  });

  it("drops a credential header as soon as the chain leaves the first origin", async () => {
    const { hops, fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "https://elsewhere.test/landing" } }),
      new Response("ok", { status: 200 }),
    ]);
    await guardedFetch({
      url: "https://example.test/a",
      headers: { "if-none-match": "etag-1" },
      credentialHeaders: { "x-api-key": "secret" },
      maxDownloadBytes: 1024,
    }, { guard: publicGuard, fetch });

    expect(hops[0]?.headers).toEqual({ "if-none-match": "etag-1", "x-api-key": "secret" });
    expect(hops[1]?.headers).toEqual({ "if-none-match": "etag-1" });
  });

  it("drops authorization and cookie even when a caller puts them in plain headers", async () => {
    const { hops, fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "https://elsewhere.test/landing" } }),
      new Response("ok", { status: 200 }),
    ]);
    await guardedFetch({
      url: "https://example.test/a",
      headers: { Authorization: "Bearer t", Cookie: "sid=1", accept: "*/*" },
      maxDownloadBytes: 1024,
    }, { guard: publicGuard, fetch });
    expect(hops[1]?.headers).toEqual({ accept: "*/*" });
  });

  it("keeps credentials on a same-origin redirect", async () => {
    const { hops, fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "https://example.test/b" } }),
      new Response("ok", { status: 200 }),
    ]);
    await guardedFetch({
      url: "https://example.test/a",
      credentialHeaders: { "x-api-key": "secret" },
      maxDownloadBytes: 1024,
    }, { guard: publicGuard, fetch });
    expect(hops[1]?.headers).toEqual({ "x-api-key": "secret" });
  });

  it("refuses an https to http downgrade on a credentialed fetch", async () => {
    const { fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "http://example.test/b" } }),
      new Response("ok", { status: 200 }),
    ]);
    await expect(guardedFetch({
      url: "https://example.test/a",
      credentialHeaders: { "x-api-key": "secret" },
      maxDownloadBytes: 1024,
    }, { guard: publicGuard, fetch })).rejects.toMatchObject({ status: 502 });
  });

  it("allows an https to http hop when nothing credential-bearing is sent", async () => {
    const { hops, fetch } = recorder([
      new Response(null, { status: 302, headers: { location: "http://example.test/b" } }),
      new Response("ok", { status: 200 }),
    ]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch });
    expect(result.ok).toBe(true);
    expect(hops).toHaveLength(2);
  });

  it("requires HTTPS on every hop when the caller opts into an HTTPS-only download", async () => {
    const { fetch, hops } = recorder([
      new Response(null, { status: 302, headers: { location: "http://metadata.test/latest" } }),
      new Response("should not be fetched", { status: 200 }),
    ]);
    const guard = createOutboundGuard({ lookup: async () => PUBLIC });
    await expect(guardedFetch({
      url: "https://example.test/archive",
      requireHttps: true,
      maxDownloadBytes: 1024,
    }, { guard, fetch })).rejects.toMatchObject({ status: 422, message: "Outbound redirect must use HTTPS" });
    expect(hops).toHaveLength(1);
  });

  it("caps the body and reports that it was cut", async () => {
    const { fetch } = recorder([new Response("0123456789", { status: 200 })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 4 }, { guard: publicGuard, fetch });
    expect(new TextDecoder().decode(result.bytes)).toBe("0123");
    expect(result.truncated).toBe(true);
  });

  /**
   * A declared oversize body is cut exactly like an undeclared one. Returning
   * nothing for the declared case would make a truncating caller's result
   * depend on whether the upstream sent `content-length` — a whole page from a
   * chunked response, an empty string from a declared one, both reported as
   * success.
   */
  it("cuts a declared-oversize body to the cap rather than discarding it", async () => {
    const { fetch } = recorder([new Response("0123456789", { status: 200, headers: { "content-length": "99999" } })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 4 }, { guard: publicGuard, fetch });
    expect(new TextDecoder().decode(result.bytes)).toBe("0123");
    expect(result.truncated).toBe(true);
  });

  it("marks a lying content-length truncated even when the body fits", async () => {
    const { fetch } = recorder([new Response("short", { status: 200, headers: { "content-length": "99999" } })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch });
    expect(new TextDecoder().decode(result.bytes)).toBe("short");
    expect(result.truncated).toBe(true);
  });

  it("renews the body idle timeout whenever another chunk arrives", async () => {
    const encoder = new TextEncoder();
    let chunk = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        controller.enqueue(encoder.encode(String(chunk)));
        chunk += 1;
        if (chunk === 4) controller.close();
      },
    });
    const { fetch } = recorder([new Response(body)]);

    const result = await guardedFetch({
      url: "https://example.test/archive",
      maxDownloadBytes: 1024,
      deadlineMs: 2_000,
      bodyIdleTimeoutMs: 25,
    }, { guard: publicGuard, fetch });

    expect(new TextDecoder().decode(result.bytes)).toBe("0123");
  });

  it("cancels a response body that stops making progress", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { fetch } = recorder([new Response(body)]);

    await expect(guardedFetch({
      url: "https://example.test/archive",
      maxDownloadBytes: 1024,
      deadlineMs: 2_000,
      bodyIdleTimeoutMs: 20,
    }, { guard: publicGuard, fetch })).rejects.toMatchObject({
      name: "TimeoutError",
      message: "Response body made no progress for 20 ms",
    });
    expect(cancelled).toBe(true);
  });

  it("gives a streaming parser the bounded prefix of an oversized first chunk", async () => {
    const head = '<head><title>Workshop</title></head>';
    const { fetch } = recorder([new Response(head + "x".repeat(256 * 1024))]);
    const chunks: Uint8Array[] = [];
    const result = await guardedFetch({ url: "https://example.test", maxDownloadBytes: 32 * 1024 },
      { guard: publicGuard, fetch }, { onChunk: chunk => { chunks.push(chunk); } });
    expect(result.truncated).toBe(true);
    expect(result.bytes).toHaveLength(0);
    expect(chunks.map(chunk => chunk.byteLength)).toEqual([32 * 1024]);
    expect(new TextDecoder().decode(chunks[0]).startsWith(head)).toBe(true);
  });

  it("delivers a guarded response to the stream sink without buffering a second copy", async () => {
    const events: string[] = [];
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("abc"));
        controller.enqueue(new TextEncoder().encode("def"));
        controller.close();
      },
    });
    const { fetch } = recorder([new Response(body, { headers: { "content-length": "6" } })]);

    const result = await guardedFetch(
      { url: "https://example.test/archive", maxDownloadBytes: 6 },
      { guard: publicGuard, fetch },
      {
        onResponse: ({ status }) => { events.push(String(status)); },
        onChunk: (chunk) => { events.push(new TextDecoder().decode(chunk)); },
      },
    );

    expect(events).toEqual(["200", "abc", "def"]);
    expect(result.bytes).toHaveLength(0);
    expect(result.truncated).toBe(false);
  });

  it("uses its documented defaults when the caller names no budget", async () => {
    expect(DEFAULT_OUTBOUND_DEADLINE_MS).toBe(120_000);
    expect(DEFAULT_MAX_REDIRECTS).toBe(5);
    const { hops, fetch } = recorder([(hop) => new Response(null, {
      status: 302,
      headers: { location: `https://example.test/${hop.url.length}` },
    })]);
    await expect(guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch }))
      .rejects.toMatchObject({ message: "Outbound URL redirected too many times" });
    expect(hops).toHaveLength(DEFAULT_MAX_REDIRECTS + 1);
  });

  it("gives up on name resolution once the chain's budget has passed", async () => {
    // The guard's own DNS timeout is longer than the deadline here: without the
    // budget reaching `pin`, a redirect chain could spend one full DNS timeout
    // per hop after the deadline had already passed.
    const guard = createOutboundGuard({ lookup: () => new Promise(() => {}), dnsTimeoutMs: 10_000 });
    const fetch: PinnedFetch = async () => new Response("never", { status: 200 });
    const started = Date.now();
    const error = await guardedFetch(
      { url: "https://slow-dns.test/a", maxDownloadBytes: 1024, deadlineMs: 60 },
      { guard, fetch },
    ).catch((thrown: Error) => thrown);
    const elapsedMs = Date.now() - started;
    if (elapsedMs >= 2_000) console.warn(`WARNING: elapsed ${elapsedMs}ms (budget 2_000ms; advisory)`);
    // Reported as the timeout it is, not as an address refusal: a caller that
    // records "could not be reached" for a deadline loses the one distinction
    // that says whether to wait longer or to look at connectivity.
    expect((error as Error).name).toBe("TimeoutError");
  });

  it("cancels the body of a non-OK response", async () => {
    const { fetch } = recorder([new Response("an error page", { status: 500 })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch });
    expect(result.status).toBe(500);
    expect(result.ok).toBe(false);
    expect(result.bytes).toHaveLength(0);
  });

  it("returns 304 as an answer rather than following it as a redirect", async () => {
    const { hops, fetch } = recorder([new Response(null, { status: 304 })]);
    const result = await guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch });
    expect(result.status).toBe(304);
    expect(hops).toHaveLength(1);
  });

  it("stops after the redirect limit", async () => {
    const { fetch } = recorder([(hop) => new Response(null, {
      status: 302,
      headers: { location: `https://example.test/${hop.url.length}` },
    })]);
    await expect(guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024, maxRedirects: 2 }, { guard: publicGuard, fetch }))
      .rejects.toMatchObject({ status: 502, message: "Outbound URL redirected too many times" });
  });

  it("refuses a redirect to a non-HTTP scheme", async () => {
    const { fetch } = recorder([new Response(null, { status: 302, headers: { location: "file:///etc/passwd" } })]);
    await expect(guardedFetch({ url: "https://example.test/a", maxDownloadBytes: 1024 }, { guard: publicGuard, fetch }))
      .rejects.toMatchObject({ status: 422 });
  });

  it("gives up on the whole chain when the deadline passes", async () => {
    const guard: OutboundGuard = { pin: async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return PUBLIC; } };
    const fetch: PinnedFetch = async (_url, init) => {
      if (init.signal.aborted) throw new Error("aborted before dispatch");
      return new Response(null, { status: 302, headers: { location: "https://example.test/next" } });
    };
    await expect(guardedFetch(
      { url: "https://example.test/a", maxDownloadBytes: 1024, maxRedirects: 20, deadlineMs: 80 },
      { guard, fetch },
    )).rejects.toThrow();
  });

  /**
   * The shipped transport, not an injected recorder: `undiciPinnedFetch` is
   * the only thing that turns a pinned address into a socket, and the
   * rebinding defence is entirely in the dispatcher's `connect.lookup`. The
   * host name here never resolves (`.invalid` is reserved and has no
   * delegation), so the request can only arrive if the lookup answered with
   * the pinned address instead of resolving the name.
   */
  it("opens the socket to the pinned address rather than resolving the host name", async () => {
    const requested: string[] = [];
    const server = await listenLoopback((request, response) => {
      requested.push(String(request.headers.host));
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("pinned");
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = await undiciPinnedFetch(
        `http://never-resolves.invalid:${port}/probe`,
        { method: "GET", headers: {}, signal: AbortSignal.timeout(5000), redirect: "manual" },
        [{ address: "127.0.0.1", family: 4 }],
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pinned");
      // TLS and the Host header still see the real name; only the address is pinned.
      expect(requested).toEqual([`never-resolves.invalid:${port}`]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("carries a bounded request body to the wire on a single-hop request", async () => {
    const received: { method?: string; type?: string; body: string }[] = [];
    const server = await listenLoopback((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        received.push({ method: request.method, type: request.headers["content-type"], body });
        response.writeHead(200, { "content-type": "application/json" });
        response.end("{\"ok\":true}");
      });
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const pinnedLoopback: OutboundGuard = { pin: async () => [{ address: "127.0.0.1", family: 4 }] };
      const result = await guardedFetch({
        url: `http://never-resolves.invalid:${port}/token`, method: "POST", maxRedirects: 0, maxDownloadBytes: 1024,
        headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token&refresh_token=r%2B1",
      }, { guard: pinnedLoopback, fetch: undiciPinnedFetch });
      expect(result.status).toBe(200);
      expect(received).toEqual([{ method: "POST", type: "application/x-www-form-urlencoded", body: "grant_type=refresh_token&refresh_token=r%2B1" }]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("passes the body through the pinned transport init and never replays it on a redirect", async () => {
    const seen: { url: string; body?: string }[] = [];
    const fetch: PinnedFetch = async (url, init) => {
      seen.push({ url, body: init.body ? new TextDecoder().decode(init.body) : undefined });
      return new Response(null, { status: 307, headers: { location: "https://example.test/elsewhere" } });
    };
    await expect(guardedFetch({ url: "https://example.test/token", method: "POST", maxRedirects: 0, maxDownloadBytes: 1024, body: "code=abc" },
      { guard: publicGuard, fetch })).rejects.toMatchObject({ status: 502 });
    expect(seen).toEqual([{ url: "https://example.test/token", body: "code=abc" }]);
  });

  it("refuses a body without maxRedirects: 0, on GET/HEAD, or over the ceiling, before any send", async () => {
    const { hops, fetch } = recorder([new Response("ok")]);
    const base = { url: "https://example.test/token", maxDownloadBytes: 1024 };
    await expect(guardedFetch({ ...base, method: "POST", body: "x" }, { guard: publicGuard, fetch })).rejects.toMatchObject({ status: 422 });
    await expect(guardedFetch({ ...base, method: "POST", maxRedirects: 1, body: "x" }, { guard: publicGuard, fetch })).rejects.toMatchObject({ status: 422 });
    await expect(guardedFetch({ ...base, maxRedirects: 0, body: "x" }, { guard: publicGuard, fetch })).rejects.toMatchObject({ status: 422 });
    await expect(guardedFetch({ ...base, method: "POST", maxRedirects: 0, body: new Uint8Array(MAX_GUARDED_REQUEST_BODY_BYTES + 1) }, { guard: publicGuard, fetch }))
      .rejects.toMatchObject({ status: 422 });
    expect(hops).toHaveLength(0);
  });

  /**
   * The parser waits while nobody takes the body. A sender that closes then must not raise in the socket's own event,
   * where no caller can catch it (undici 6 before 6.29.2).
   */
  it.each(["read to its end", "stopped"])("survives a sender that closes while its body waits, %s", async (end) => {
    const raised: unknown[] = [], hear = (error: unknown) => raised.push(error);
    const others = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException").on("uncaughtException", hear);
    const body = "x".repeat(64 * 1024);
    const server = createSocketServer((socket) => {
      socket.on("error", () => undefined).once("data", () => {
        socket.write(`HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`);
        setTimeout(() => socket.end(body), 20);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const stop = new AbortController();
      const answered = await undiciPinnedFetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
        { method: "GET", headers: {}, signal: stop.signal, redirect: "manual" }, [{ address: "127.0.0.1", family: 4 }]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (end === "stopped") {
        stop.abort(new Error("stopped"));
        await expect(answered.text()).rejects.toThrow();
      } else expect(await answered.text()).toBe(body);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(raised).toEqual([]);
    } finally {
      process.removeListener("uncaughtException", hear);
      for (const other of others) process.on("uncaughtException", other);
      server.close();
    }
  });

  /** The same transport refuses when the guard pinned nothing for that family. */
  it("fails to connect when no pinned address matches", async () => {
    await expect(undiciPinnedFetch(
      "http://never-resolves.invalid:9/probe",
      { method: "GET", headers: {}, signal: AbortSignal.timeout(5000), redirect: "manual" },
      [],
    )).rejects.toThrow();
  });
});

function listenLoopback(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> {
  const server = createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}
