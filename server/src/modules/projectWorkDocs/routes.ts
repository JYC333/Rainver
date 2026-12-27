import { PROJECT_WORK_DOCS_ROUTES, type WorkDocAgentOptionsDto } from "@rainver/protocol";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, HttpError, params, resolveIdentity, sendRouteError } from "../routeUtils/common.js";
import { assertProjectWriter, canReadProject } from "../projects/access.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { registerOperationAdapterRoutes } from "../systemActions/sessionOperationAdapters.js";
import { exportWorkDocsZip } from "./documents.js";
import { listWorkDocsAgents } from "./executor.js";
import { workDocsState } from "./state.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  app.get("/api/v1/projects/:projectId/work-docs", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      reply.header("cache-control", "private, no-store");
      return reply.send(await workDocsState(dbPool(context.config), identity.spaceId, params(request).projectId ?? "", identity.userId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // The Agents a writer may choose to organise this Project, each with what stands in the way of it for them now.
  app.get("/api/v1/projects/:projectId/work-docs/agents", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const db = dbPool(context.config), projectId = params(request).projectId ?? "";
      await assertProjectWriter(db, identity.spaceId, projectId, identity.userId, { allowArchived: true });
      reply.header("cache-control", "private, no-store");
      return reply.send({ items: await listWorkDocsAgents(db, identity.spaceId, projectId, identity.userId) } satisfies WorkDocAgentOptionsDto);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Optional Markdown export: only documents the person reads in full, links between them made relative.
  app.get("/api/v1/projects/:projectId/work-docs/export", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const db = dbPool(context.config), projectId = params(request).projectId ?? "";
      if (!await canReadProject(db, identity.spaceId, projectId, identity.userId)) throw new HttpError(404, "Project not found");
      const exported = await exportWorkDocsZip(db, identity.spaceId, projectId, identity.userId);
      if (!exported.files.length) throw new HttpError(404, "No work documents to export");
      // B11: an export reads every included document in full (cross-person reads are what the service records).
      await new ContentAccessAuditService(db).recordReads({ spaceId: identity.spaceId, resourceType: "space_object", resourceIds: exported.noteIds, viewerUserId: identity.userId, accessType: "detail_read" });
      reply.header("content-type", "application/zip");
      reply.header("content-disposition", `attachment; filename="work-docs-${new Date().toISOString().slice(0, 10)}.zip"`);
      reply.header("cache-control", "private, no-store").header("x-content-type-options", "nosniff");
      return reply.send(Buffer.from(exported.zip));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  registerOperationAdapterRoutes(app, context, PROJECT_WORK_DOCS_ROUTES);
}
