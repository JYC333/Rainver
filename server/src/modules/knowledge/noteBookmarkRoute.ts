import { personalReceiptSpace } from "../access/personalSpace.js";
import type { FastifyInstance } from "fastify";
import type { ServerConfig } from "../../config.js";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, HttpError, jsonBody, optionalString, resolveIdentity, sendRouteError } from "../routeUtils/common.js";
import { bookmarkMetadataParser } from "../sources/contentParsing.js";
import { fetchGuarded } from "../sources/outboundUrlSafety.js";
import { consumeConnectionQuota } from "../sources/sourceQuotaBucket.js";

const HEAD_BYTES = 32 * 1024;
const STOP_READING = new Error("Bookmark preview is complete");

/** What a preview reaches outside this route: the person's quota and the page itself. */
const bookmarkIo = {
  async reserveQuota(config: ServerConfig, userId: string): Promise<{ allowed: boolean }> {
    const db = dbPool(config);
    return consumeConnectionQuota(db, await personalReceiptSpace(db, userId),
      `note-bookmark:${userId}`, { window: "minute", limit_count: 10 });
  },
  fetchPage: fetchGuarded,
};

export function registerNoteBookmarkRoute(app: FastifyInstance, context: ModuleContext, io: typeof bookmarkIo = bookmarkIo): void {
  const active = new Set<string>();
  const recent: number[] = [];
  let reserving = 0;
  app.post("/api/v1/knowledge/notes/bookmark-preview", { bodyLimit: 4096 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const href = optionalString(jsonBody(request).href);
      if (!href || href.length > 2048 || !URL.canParse(href) || !["http:", "https:"].includes(new URL(href).protocol)) throw new HttpError(422, "Invalid bookmark address");
      const now = Date.now();
      while (recent.length && recent[0]! <= now - 60_000) recent.shift();
      if (active.has(identity.userId) || active.size >= 8 || recent.length + reserving >= 60) {
        throw new HttpError(429, "Too many bookmark previews");
      }
      active.add(identity.userId);
      try {
        reserving++;
        try {
          const quota = await io.reserveQuota(context.config, identity.userId);
          if (!quota.allowed) throw new HttpError(429, "Too many bookmark previews");
          recent.push(Date.now());
        } finally {
          reserving--;
        }

        const parser = bookmarkMetadataParser();
        const decoder = new TextDecoder();
        try {
          await io.fetchPage({
            url: href, deadlineMs: 3500, maxDownloadBytes: HEAD_BYTES,
            headers: { "accept-encoding": "identity" },
          }, undefined, {
            onResponse({ headers }) {
              const type = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
              if (type !== "text/html" && type !== "application/xhtml+xml") throw STOP_READING;
            },
            onChunk(chunk) {
              if (parser.write(decoder.decode(chunk, { stream: true }))) throw STOP_READING;
            },
          });
        } catch (error) {
          if (error !== STOP_READING) return reply.send({ title: null, description: null });
        }
        return reply.send(parser.result());
      } finally {
        active.delete(identity.userId);
      }
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}
