import { getDbPool } from '../../db/pool.js';
import { assertDocumentUploadTarget } from './documentUpload.js';
import { PROJECT_DOCUMENT_MAX_BYTES } from "@rainver/protocol";
import { resolveRequestId } from "../../gateway/requestContext.js";
import { resolveIdentity as resolveRouteIdentity, sendRouteError } from "../routeUtils/common.js";
import { sessionActor } from "../systemActions/operations/actor.js";
import { operationRuntime } from "../systemActions/operations/runtime.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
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

  app.get("/api/v1/artifacts", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    const parsed = parseListFilters(request);
    if ("error" in parsed) return reply.code(422).send({ detail: parsed.error });
    try {
      return reply.send(
        await repository(context).listVisible(identity.spaceId, identity.userId, parsed.filters),
      );
    } catch (error) {
      return sendArtifactError(reply, error);
    }
  });

  app.get("/api/v1/artifacts/:artifactId", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    const artifactId = params(request).artifactId ?? "";
    const artifact = await repository(context).getVisible(
      identity.spaceId,
      identity.userId,
      artifactId,
      true,
      query(request).project_folder_id ?? null,
    );
    if (!artifact) return reply.code(404).send({ detail: "Artifact not found" });
    return reply.send(artifact);
  });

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

function parseListFilters(request: FastifyRequest):
  | {
      filters: {
        artifactType: string | null;
        runId: string | null;
        projectId: string | null;
        projectFolderId: string | null;
        includeSystemArchives: boolean;
        documentsOnly: boolean;
        limit: number;
        offset: number;
      };
    }
  | { error: string } {
  const q = query(request);
  const limit = intQuery(q.limit, 50);
  const offset = intQuery(q.offset, 0);
  if (limit === null || limit < 0 || limit > 200) {
    return { error: "limit must be between 0 and 200" };
  }
  if (offset === null || offset < 0) return { error: "offset must be non-negative" };
  return {
    filters: {
      artifactType: q.artifact_type ?? null,
      runId: q.run_id ?? null,
      projectId: q.project_id ?? null,
      projectFolderId: q.project_folder_id ?? null,
      includeSystemArchives: q.include_system_archives === "true",
      documentsOnly: q.documents_only === "true",
      limit,
      offset,
    },
  };
}

function sendArtifactError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ArtifactValidationError || error instanceof ArtifactNotExportableError) {
    return reply.code(error.statusCode).send({ detail: error.message });
  }
  throw error;
}

function params(request: FastifyRequest): Record<string, string | undefined> {
  return request.params as Record<string, string | undefined>;
}

function query(request: FastifyRequest): Record<string, string | undefined> {
  return request.query as Record<string, string | undefined>;
}

function intQuery(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : null;
}
