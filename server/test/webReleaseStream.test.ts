import { PassThrough } from "node:stream";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { expect, it, vi } from "vitest";
import { createWebReleaseStream, MAX_WEB_RELEASE_STREAMS } from "../src/modules/streaming/webReleaseStream.js";

const headers = { accept: "text/event-stream" };

it.each(["shutdown", "disconnect"])("ends the public stream on %s", async (reason) => {
  const raw = Object.assign(new PassThrough(), { writeHead: vi.fn() });
  const shutdown = new AbortController();
  const request = { id: "request", headers } as FastifyRequest;
  const reply = { raw, hijack: vi.fn() } as unknown as FastifyReply;
  const stream = createWebReleaseStream(shutdown.signal)(request, reply);
  expect(raw.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
    "content-type": "text/event-stream; charset=utf-8",
    "x-accel-buffering": "no",
    "cache-control": expect.stringContaining("no-store"),
  }));
  expect(raw.read().toString()).toBe(": web release\n\n");
  if (reason === "shutdown") shutdown.abort();
  else raw.destroy();
  await stream;
  expect(raw.writableEnded || raw.destroyed).toBe(true);
  expect(raw.listenerCount("close")).toBe(0);
});

it("bounds real concurrent release streams independently of headers, probes and other routes", async () => {
  const app = Fastify();
  const shutdown = new AbortController();
  const stream = createWebReleaseStream(shutdown.signal);
  app.addHook("preClose", async () => shutdown.abort());
  app.get("/release", { exposeHeadRoute: false }, stream);
  app.get("/health", async () => ({ ok: true }));
  app.get("/other-stream", async (_request, reply) => reply.type("text/event-stream").send("data: available\n\n"));
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const open = (ip: number) => fetch(url + "/release", { headers: { ...headers, "x-forwarded-for": `192.0.2.${ip}` } });
  try {
    const streams = await Promise.all(Array.from({ length: MAX_WEB_RELEASE_STREAMS }, (_, ip) => open(ip)));
    expect(streams.every((response) => response.status === 200)).toBe(true);
    const overflow = await open(240);
    expect(overflow.status).toBe(503);
    await overflow.text();
    expect((await app.inject({ url: "/release" })).statusCode).toBe(406);
    expect((await app.inject({ url: "/release", method: "HEAD" })).statusCode).toBe(404);
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/other-stream", headers })).payload).toBe("data: available\n\n");
    await streams[0].body!.cancel();
    await vi.waitFor(async () => {
      const next = await open(241);
      await next.body?.cancel();
      expect(next.status).toBe(200);
    });
    await Promise.all(streams.slice(1).map((response) => response.body?.cancel()));
  } finally {
    await app.close();
  }
});
