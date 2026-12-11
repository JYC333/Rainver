import { getDbPool } from '../../db/pool.js';
import { assertDocumentUploadTarget } from './documentUpload.js';
import { PROJECT_DOCUMENT_MAX_BYTES } from "@rainver/protocol";
import { resolveRequestId } from "../../gateway/requestContext.js";
import { params, query, resolveIdentity as resolveRouteIdentity, sendRouteError } from "../routeUtils/common.js";
import { sessionActor } from "../systemActions/operations/actor.js";
import { operationRuntime } from "../systemActions/operations/runtime.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { artifactPersonReads } from "./personReads.js";
import {
  ArtifactNotExportableError,
  ArtifactValidationError,
  PgArtifactRepository,
} from "./repository.js";

type ArtifactIdentity = { spaceId: string; userId: string };
type ArtifactIdentityOverride =
  | ArtifactIdentity
  | ((request: FastifyRequest) => Promise<ArtifactIdentity | null> | ArtifactIdentity | null);

type ArtifactRepository = Pick<PgArtifactRepository, "listVisible" | "getVisible" | "exportVisible">;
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
  return repositoryFactoryOverride?.(context) ?? PgArtifactRepository.fromConfig(context.config);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  app.post("/api/v1/projects/:projectId/artifacts/documents", { config: { operation: "artifact.document.upload" } }, async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    const requestId = resolveRequestId(request);
    reply.header("x-request-id", requestId).header("cache-control", "private, no-store");
    try {
      const projectId = params(request).projectId;
      if (!projectId) return reply.code(404).send({ detail: 'Project not found' });
      if (!context.config.databaseUrl) return reply.code(503).send({ detail: 'Database unavailable' });
      await assertDocumentUploadTarget(getDbPool(context.config.databaseUrl), identity.spaceId, projectId, identity.userId);
      const file = await request.file({ limits: { files: 1, fields: 0, fileSize: PROJECT_DOCUMENT_MAX_BYTES + 1 } });
      if (!file) return reply.code(422).send({ detail: "A document file is required" });
      const bytes = await file.toBuffer();
      if (file.file.truncated || bytes.length > PROJECT_DOCUMENT_MAX_BYTES) {
        return reply.code(413).send({ detail: "Document exceeds the upload limit" });
      }
      const key = request.headers["idempotency-key"];
      const result = await (await operationRuntime(context.config)).execute("artifact.document.upload", {
        project_id: projectId, filename: file.filename, content_base64: bytes.toString("base64"),
      }, sessionActor(identity), requestId, typeof key === "string" ? key : undefined);
      return reply.code(result.http_status).send(result.body);
    } catch (error) {
      if ((error as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") {
        return reply.code(413).send({ detail: "Document exceeds the upload limit" });
      }
      return sendRouteError(reply, error);
    }
  });

  // Shared with the Web personal Assistant: one read function per route.
  const resolve = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context, request, reply);
  registerPersonReadRoute(app, artifactPersonReads.list, resolve, () => repository(context));
  registerPersonReadRoute(app, artifactPersonReads.get, resolve, () => repository(context));

  app.get("/api/v1/artifacts/:artifactId/export", async (request, reply) => {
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
      );
      if (!exported) return reply.code(404).send({ detail: "Artifact not found" });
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
  });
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
  throw error;
}
