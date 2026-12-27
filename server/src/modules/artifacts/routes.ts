import { HttpError, optionalString, params, query, resolveIdentity as resolveRouteIdentity, sendRouteError } from "../routeUtils/common.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { serveFile } from "../files/index.js";
import { registerSourceItemFiles, sendCover, sendPdf } from "../sources/originalFiles.js";
import { registerProjectDocumentFiles } from "./documentFiles.js";
import { artifactPersonReads } from "./personReads.js";
import { ArtifactNotExportableError, PgArtifactFileReader } from "./fileReader.js";
import { ArtifactValidationError } from "./repository.js";

type ArtifactIdentity = { spaceId: string; userId: string };
type ArtifactIdentityOverride =
  | ArtifactIdentity
  | ((request: FastifyRequest) => Promise<ArtifactIdentity | null> | ArtifactIdentity | null);

type ArtifactRepository = Pick<PgArtifactFileReader, "listVisible" | "getVisible" | "exportVisible" | "openContent">;
type ArtifactRepositoryFactory = (context: ModuleContext) => ArtifactRepository;

let repositoryFactoryOverride: ArtifactRepositoryFactory | null = null;
let identityOverride: ArtifactIdentityOverride | null = null;

export function __setArtifactRepositoryFactoryForTests(
  factory: ArtifactRepositoryFactory | null,
): void {
  repositoryFactoryOverride = factory;
}

export function __setArtifactIdentityForTests(identity: ArtifactIdentityOverride | null): void {
  identityOverride = identity;
}

function repository(context: ModuleContext): ArtifactRepository {
  return repositoryFactoryOverride?.(context) ?? PgArtifactFileReader.fromConfig(context.config);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerProjectDocumentFiles();
  // A capture's Artifact opens as its Source item's file.
  registerSourceItemFiles();
  // Shared with the Web personal Assistant: one read function per route.
  const resolve = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context, request, reply);
  registerPersonReadRoute(app, artifactPersonReads.list, resolve, () => repository(context));
  registerPersonReadRoute(app, artifactPersonReads.get, resolve, () => repository(context));

  // A stored original opened in Rainver's own viewer; the download below keeps its own permission.
  app.route({ method: ["GET", "HEAD"], url: "/api/v1/artifacts/:artifactId/content", handler: async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const original = await repository(context).openContent(identity.spaceId, identity.userId, params(request).artifactId ?? "", {
        projectId: query(request).project_id ?? null, versionId: optionalString(query(request).version_id),
      });
      if (!original) return reply.code(404).send({ detail: "Artifact not found" });
      return await sendPdf(reply, request, context.config, original.opened,
        { beforeBytes: original.recordRead, viewOnly: original.viewOnly });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  } });

  // Page 1 of a PDF as a small picture, through the gate of the content. A list shows it beside the title, so it is no reading.
  app.get("/api/v1/artifacts/:artifactId/cover", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const original = await repository(context).openContent(identity.spaceId, identity.userId, params(request).artifactId ?? "", {
        projectId: query(request).project_id ?? null, versionId: optionalString(query(request).version_id),
      });
      if (!original) return reply.code(404).send({ detail: "Artifact not found" });
      return await sendCover(reply, context.config, original.opened);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.route({ method: ["GET", "HEAD"], url: "/api/v1/artifacts/:artifactId/export", handler: async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    const artifactId = params(request).artifactId ?? "";
    try {
      const exported = await repository(context).exportVisible(
        identity.spaceId,
        identity.userId,
        artifactId,
        query(request).project_folder_id ?? null,
        query(request).project_id ?? null,
        optionalString(query(request).version_id),
      );
      if (!exported) return reply.code(404).send({ detail: "Artifact not found" });
      if (exported.original && "authorized" in exported.original.opened) {
        return await serveFile(reply.header("cache-control", "private, no-store"), request, context.config, exported.original.opened.authorized, {
          download: { mediaType: exported.mediaType }, beforeBytes: exported.original.recordRead,
        });
      }
      reply.header("content-type", exported.mediaType);
      const original = exported.artifact.artifact_type === "project_document"
        ? `; filename*=UTF-8''${encodeURIComponent(exported.artifact.title).replace(/['()*]/g, ch => `%${ch.charCodeAt(0).toString(16)}`)}`
        : "";
      reply.header("content-disposition", `attachment; filename="${exported.filename}"${original}`);
      reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
      if (exported.body) return reply.send(exported.body);
      return reply.send(exported.stream);
    } catch (error) {
      return sendArtifactError(reply, error);
    }
  } });
}

async function resolveIdentity(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<ArtifactIdentity | null> {
  if (identityOverride) {
    return typeof identityOverride === "function"
      ? identityOverride(request)
      : identityOverride;
  }
  return resolveRouteIdentity(context.config, request, reply);
}

function sendArtifactError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ArtifactValidationError || error instanceof ArtifactNotExportableError) {
    return reply.code(error.statusCode).send({ detail: error.message });
  }
  if (error instanceof HttpError) return sendRouteError(reply, error);
  throw error;
}
