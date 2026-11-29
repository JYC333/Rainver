import { findSpec } from "../agentRoles/routes.js";
import { assertLibraryPackageVisible, hiddenBuiltinKeys } from "./libraryAccess.js";
import { getDbPool } from "../../db/pool.js";
import { listSystemResourceOptions, listSystemResources } from "../dataPacks/library.js";
import {registerSkillSourceResultRoute} from './sourceRequests.js';
import {registerOperationAdapters} from '../systemActions/operations/routeAdapter.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import * as protocol from "@rainver/protocol";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  HttpError,
  optionalString,
  parsePage,
  params,
  query,
  resolveIdentity as resolveRouteIdentity,
  sendRouteError,
  type SpaceUserIdentity,
} from "../routeUtils/common.js";
import { PgSkillsRepository } from "./repository.js";
import { SkillsService } from "./service.js";

function repository(context: ModuleContext): PgSkillsRepository {
  return PgSkillsRepository.fromConfig(context.config);
}
function service(context: ModuleContext): SkillsService {
  return new SkillsService(repository(context),undefined,context.config);
}

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const db = () => {
    if (!context.config.databaseUrl) throw new HttpError(503, "Resource library requires canonical storage");
    return getDbPool(context.config.databaseUrl);
  };
  registerSkillSourceResultRoute(app,context);
  registerOperationAdapters(app,context.config,[
    {method:'POST',url:'/api/v1/skill-sources/hosts/:hostId/scan',operation:'skill.source.scan',params:{hostId:'host_id'}},
    {method:'POST',url:'/api/v1/skill-sources/import-preview',operation:'skill.source.preview',bodyLimit:5*1024*1024},
    {method:'POST',url:'/api/v1/skill-sources/import',operation:'skill.source.import',bodyLimit:5*1024*1024},
    {method:'PUT',url:'/api/v1/skills/:skillPackageId/local-overlay',operation:'skill.overlay.upsert',params:{skillPackageId:'skill_package_id'}},
    {method:'POST',url:'/api/v1/skill-packages/:skillPackageId/binding-proposal',operation:'skill.binding.propose',params:{skillPackageId:'skill_package_id'}},
    {method:'POST',url:'/api/v1/skill-packages/:skillPackageId/review-proposal',operation:'skill.review.propose',params:{skillPackageId:'skill_package_id'}},
  ]);
  app.get("/api/v1/system-resources", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      if (!context.config.databaseUrl) return reply.code(503).send({ detail: "Resource library requires canonical storage" });
      const view = query(request).view;
      return reply.send(await listSystemResources(getDbPool(context.config.databaseUrl), context.config, identity, {
        skillsOnly: view === "skills", omitContent: view === "choices",
      }));
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get("/api/v1/system-resources/options", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const roleId = optionalString(query(request).role_id);
      const client = db();
      const role = roleId ? await findSpec(context.config, roleId, { db: client, ...identity }) : null;
      if (roleId && (!role || role.pluginId || role.visibility === "system_internal" || role.status !== "published")) {
        throw new HttpError(404, "Agent role not found");
      }
      return reply.send(await listSystemResourceOptions(client, identity.spaceId, role?.id ?? null));
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get("/api/v1/skills/available", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const q = query(request);
      // Room menus name their addressed Agents: comma-separated or repeated.
      const recipients = [q.recipient_agent_ids].flat().flatMap(value => typeof value === "string" ? value.split(",") : [])
        .map(value => value.trim()).filter(Boolean);
      return reply.send(await repository(context).listAvailableSkills(identity, {
        session_id: optionalString(q.session_id) ?? undefined, project_id: optionalString(q.project_id) ?? undefined,
        agent_id: optionalString(q.agent_id) ?? undefined, recipient_agent_ids: recipients,
      }));
    } catch (error) { return sendRouteError(reply, error); }
  });
  app.get("/api/v1/skills/index", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const result = await service(context).listSkillLibraryIndex(identity, await hiddenBuiltinKeys(db(), context.config, identity));
      return reply.send(protocol.SkillLibraryIndexResponseSchema.parse(result));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/skills/:skillPackageId/local-overlay", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      await assertLibraryPackageVisible(db(), context.config, identity, params(request).skillPackageId ?? "");
      const overlay = await service(context).getSkillLocalOverlay(
        identity,
        params(request).skillPackageId ?? "",
        query(request),
      );
      if (!overlay) return reply.code(404).send({ detail: "Skill local overlay not found" });
      return reply.send(protocol.SkillLocalOverlaySchema.parse(overlay));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/skill-packages", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      const { limit, offset } = parsePage(query(request), 50);
      return reply.send(await repository(context).listSkillPackages(identity, {
        limit, offset, hiddenBuiltinKeys: await hiddenBuiltinKeys(db(), context.config, identity),
      }));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/skill-packages/:skillPackageId", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      await assertLibraryPackageVisible(db(), context.config, identity, params(request).skillPackageId ?? "");
      const found = await service(context).getSkillPackage(
        identity,
        params(request).skillPackageId ?? "",
      );
      if (!found) return reply.code(404).send({ detail: "Skill package not found" });
      return reply.send(found);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/skill-packages/:skillPackageId/content", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      await assertLibraryPackageVisible(db(), context.config, identity, params(request).skillPackageId ?? "");
      return reply.send(protocol.SkillPackageContentSchema.parse(await repository(context)
        .getSkillPackageContent(identity, params(request).skillPackageId ?? "")));
    } catch (error) { return sendRouteError(reply, error); }
  });

  app.get("/api/v1/skill-packages/:skillPackageId/bindings", async (request, reply) => {
    const identity = await resolveIdentity(context, request, reply);
    if (!identity) return reply;
    try {
      await assertLibraryPackageVisible(db(), context.config, identity, params(request).skillPackageId ?? "");
      const bindings = await repository(context).listSkillBindings(identity, params(request).skillPackageId ?? "");
      return reply.send(bindings.map(binding => protocol.SkillBindingSchema.parse(binding)));
    } catch (error) { return sendRouteError(reply, error); }
  });


}

async function resolveIdentity(
  context: ModuleContext,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<SpaceUserIdentity | null> {
  return resolveRouteIdentity(context.config, request, reply);
}
