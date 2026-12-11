import { setTimeout as delay } from "node:timers/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import { resolveRequestId } from "../../gateway/requestContext.js";
import { sseResponseHeaders } from "../../gateway/sse.js";

// Each release stream uses one upstream socket and heartbeat timer. A shared
// ceiling protects both public paths without treating a proxy/NAT as one user.
export const MAX_WEB_RELEASE_STREAMS = 128;

/** The /version.json at the web edge owns release identity and compatibility. */
export function createWebReleaseStream(shutdown: AbortSignal) {
  let active = 0;

  return async function streamWebRelease(request: FastifyRequest, reply: FastifyReply) {
    const acceptsStream = request.headers.accept?.split(",").some(
      (type) => type.split(";", 1)[0].trim().toLowerCase() === "text/event-stream",
    );
    if (!acceptsStream) return reply.code(406).send({ detail: "Accept text/event-stream" });
    if (shutdown.aborted || active >= MAX_WEB_RELEASE_STREAMS) {
      return reply.header("Cache-Control", "no-store").code(503).send({ detail: "Release stream unavailable" });
    }

    active++;
    const raw = reply.raw;
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    raw.once("close", abort);
    const signal = AbortSignal.any([shutdown, disconnect.signal]);
    try {
      reply.hijack();
      raw.writeHead(200, sseResponseHeaders(resolveRequestId(request)));
      while (!signal.aborted && !raw.destroyed) {
        // Drop a stalled receiver before queuing another heartbeat.
        if (!raw.write(": web release\n\n")) { raw.destroy(); break; }
        await delay(20_000, undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      active--;
      raw.off("close", abort);
      if (!raw.destroyed) raw.end();
    }
  };
}
