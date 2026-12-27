import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, HttpError, params, resolveIdentity, sendRouteError } from "../routeUtils/common.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { findOpenUpload, uploadNotFound, uploadPath, uploadState } from "./ingests.js";
import { serveOwnUpload, setSafeHeaders } from "./serving.js";
import { fileObjectStore, StoreUnavailableError } from "./store/index.js";
import { receiveUploadBytes } from "./uploadWriter.js";
import type { FileActor } from "./useSites.js";

const TUS_VERSION = "1.0.0";
const TUS_BODY = "application/offset+octet-stream";
const UPLOAD_URL = uploadPath(":uploadId");

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const { config } = context;
  const answer = async (request: FastifyRequest, reply: FastifyReply, work: (actor: FileActor, uploadId: string) => Promise<unknown>) => {
    try {
      const identity = await resolveIdentity(config, request, reply);
      return identity ? await work(identity, params(request).uploadId!) : reply;
    } catch (error) {
      return sendRouteError(reply, error instanceof StoreUnavailableError
        ? new HttpError(503, "The file storage is not available", { detail: "The file storage is not available", code: error.message })
        : error);
    }
  };

  registerOperationAdapters(app, config, [
    { method: "POST", url: "/api/v1/me/files/:fileId/copies", operation: "file.copy_to_space", admission: "person", params: { fileId: "file_id" } },
  ]);

  // tus 1.0.0 core. Creating and ending an upload are operations.
  app.register(async (tus) => {
    // The shell's parser would read a body of any type before it could be refused.
    tus.removeAllContentTypeParsers();
    tus.addContentTypeParser(TUS_BODY, (_request, payload, done) => done(null, payload));
    tus.addHook("onRequest", async (request, reply) => {
      if (request.headers["tus-resumable"] === TUS_VERSION) return;
      await reply.code(412).header("tus-version", TUS_VERSION).send({ detail: "Unsupported tus version", code: "tus_version" });
    });
    tus.addHook("onSend", async (request, reply, payload) => {
      reply.header("tus-resumable", TUS_VERSION);
      // Node would read the rest of a refused body to its end to use the connection again.
      if (request.method === "PATCH" && reply.statusCode >= 400 && hasBody(request) && !request.raw.readableEnded) {
        reply.header("connection", "close");
      }
      return payload;
    });

    tus.head(UPLOAD_URL, async (request, reply) => answer(request, reply, async (actor, uploadId) => {
      const upload = await findOpenUpload(dbPool(config), actor, uploadId);
      if (!upload) throw uploadNotFound();
      return reply.headers({ "upload-offset": String(upload.received_bytes), "upload-length": String(upload.declared_bytes) }).send();
    }));

    tus.patch(UPLOAD_URL, { config: { exempt: "tus byte transport; its rights and size come from the upload that file.upload.begin admitted" } },
      async (request, reply) => answer(request, reply, async (actor, uploadId) => {
        const offset = header(request, "upload-offset");
        if (offset === null) throw new HttpError(400, "Upload-Offset is required", { code: "file_upload_offset_required" });
        const received = await receiveUploadBytes({ pool: dbPool(config), store: fileObjectStore(config) }, actor, uploadId, offset,
          request.body as Readable, header(request, "content-length"));
        if (!received.connected) {
          request.raw.destroy();
          return reply.hijack();
        }
        return reply.code(204).header("upload-offset", String(received.offset)).send();
      }));
  });

  app.get(UPLOAD_URL, { exposeHeadRoute: false }, async (request, reply) => answer(request, reply, async (actor, uploadId) =>
    reply.send(await uploadState(dbPool(config), actor, uploadId))));

  app.route({
    method: ["GET", "HEAD"], url: `${UPLOAD_URL}/content`,
    handler: async (request, reply) => {
      setSafeHeaders(reply);
      return answer(request, reply, async (actor, uploadId) => {
        const upload = await findOpenUpload(dbPool(config), actor, uploadId);
        if (!upload) throw uploadNotFound();
        return serveOwnUpload(reply, request, config, upload);
      });
    },
  });
}

/** Whether the request announced a body. Node calls one without any unread as well. */
const hasBody = ({ headers }: FastifyRequest) =>
  headers["transfer-encoding"] !== undefined || (headers["content-length"] !== undefined && headers["content-length"] !== "0");

/** A header holding a whole number, or null when it is absent or not one. */
function header(request: FastifyRequest, name: string): number | null {
  const value = request.headers[name];
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;
}
