import {registerProjectLiveUpdates} from './liveUpdates.js';
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { projectPersonReads } from "./personReads.js";
import {registerProjectAgentRoutes} from './projectAgentRoutes.js';
import {registerProjectSourceProposalOperationRoutes} from './sourceProposalOperationRoutes.js';
import {registerProjectCorpusOperationRoutes} from './corpusOperationRoutes.js';
import {registerProjectManagementOperationRoutes} from './managementOperationRoutes.js';
import {registerProjectSourceOperationRoutes} from './projectSourceOperationRoutes.js';
import { NO_STORE_CACHE_CONTROL } from '../../gateway/cacheControl.js';
import { introspectIdentity } from '../auth/identity.js';
import { resolveRequestId } from '../../gateway/requestContext.js';
import { operationRuntime } from '../systemActions/operations/runtime.js';
import { sessionActor } from '../systemActions/operations/actor.js';
import { OperationError } from '../systemActions/operations/errors.js';
import { registerMonitoringRoutes } from "./monitoring/routes.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool,
  HttpError,
  jsonBody,
  requiredString,
  optionalString,
  parsePage,
  params,
  query,
  resolveIdentity,
  sendRouteError,
} from "../routeUtils/common.js";
import { ProjectCorpusRepository } from "./corpusRepository.js";
import { PgProjectRepository } from "./repository.js";
import { ProjectSourceBindingService } from "./projectSourceBindingService.js";
import { ProjectKernelService } from "./kernelService.js";
import { ProjectAttentionService, registerBuiltInAttentionAdapters } from "./attentionService.js";
import { ProjectOverviewService } from "./overviewService.js";
import { ProjectOperationService } from "./projectOperationService.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerProjectCorpusOperationRoutes(app,context);
  registerProjectSourceProposalOperationRoutes(app,context);
  registerProjectManagementOperationRoutes(app,context,'projects');
  registerProjectSourceOperationRoutes(app,context);
  registerMonitoringRoutes(app, context);
  registerProjectLiveUpdates(app,context);
  registerProjectAgentRoutes(app,context);
  const repository = () => PgProjectRepository.fromConfig(context.config);
  const corpusRepository = () => new ProjectCorpusRepository(dbPool(context.config));
  const sourceBindings = () => new ProjectSourceBindingService(dbPool(context.config));
  const operations = () => new ProjectOperationService(dbPool(context.config));

  for (const [url, id] of [
    ['/api/v1/projects/:projectId/operations','project.operation.create'],
    ['/api/v1/projects/:projectId/operations/:operationId/cancel','project.operation.cancel'],
  ] as const) app.post(url, {config:{operation:id}}, async(request,reply)=>{
    const requestId=resolveRequestId(request);
    reply.header('cache-control',NO_STORE_CACHE_CONTROL);
    const resolved=await introspectIdentity(context.config,request,reply);
    if(!resolved.ok) {
      const error=resolved.reason==='denied'
        ? resolved.statusCode===401?new OperationError('authentication_required',401):new OperationError('operation_not_found',404)
        : new OperationError('operation_temporarily_unavailable',503,true);
      return reply.code(error.httpStatus).send(error.body(requestId));
    }
    let body:Record<string,unknown>;
    try { body=jsonBody(request); }
    catch { return reply.code(422).send(new OperationError('operation_invalid_input',422).body(requestId)); }
    if(Object.hasOwn(body,'project_id') || Object.hasOwn(body,'operation_id'))
      return reply.code(422).send(new OperationError('operation_invalid_input',422).body(requestId));
    const p=params(request), input=id==='project.operation.create'
      ? {...body,project_id:p.projectId}
      : {...body,project_id:p.projectId,operation_id:p.operationId};
    const key=request.headers['idempotency-key'];
    const result=await(await operationRuntime(context.config)).execute(id,input,
      sessionActor({spaceId:resolved.spaceId,userId:resolved.userId}),requestId,typeof key==='string'?key:undefined);
    return reply.code(result.http_status).send(result.body);
  });

  app.get("/api/v1/projects/:projectId/operations", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const p = params(request);
      const q=query(request),limit=q.limit===undefined?100:Number(q.limit);
      const kind = q.kind;
      if (kind !== undefined && (typeof kind !== "string" || !kind.trim() || kind.length > 32))
        throw new HttpError(422, "Invalid operation kind");
      const items=await operations().list(identity,requiredString(p.projectId,"project_id"),{limit,after_id:optionalString(q.after_id)??undefined,kind});
      if(items.length===limit)reply.header("X-Next-Cursor",items[items.length-1]!.id);
      return reply.send(items);
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/operations/:operationId", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const p = params(request);
      return reply.send(await operations().get(identity, requiredString(p.projectId, "project_id"), requiredString(p.operationId, "operation_id")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  registerPersonReadRoute(app, projectPersonReads.sourceBindings,
    (request, reply) => resolveIdentity(context.config, request, reply), () => dbPool(context.config));

  registerPersonReadRoute(app, projectPersonReads.sourceExtractionProfiles, (request, reply) => resolveIdentity(context.config, request, reply), sourceBindings);

  app.get("/api/v1/projects/:projectId/sources/health", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const p = params(request);
      return reply.send(await sourceBindings().health(identity, requiredString(p.projectId, "project_id")));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });





  registerPersonReadRoute(app, projectPersonReads.list, (request, reply) => resolveIdentity(context.config, request, reply), repository);

  registerPersonReadRoute(app, projectPersonReads.publicSummaries, (request, reply) => resolveIdentity(context.config, request, reply), repository);




  registerPersonReadRoute(app, projectPersonReads.get, (request, reply) => resolveIdentity(context.config, request, reply), repository);

  registerPersonReadRoute(app, projectPersonReads.publicSummary, (request, reply) => resolveIdentity(context.config, request, reply), repository);

  app.get("/api/v1/projects/:projectId/public-summary/editor", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      return reply.send(await repository().getPublicSummaryEditorState(identity, params(request).projectId ?? ""));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });












  registerPersonReadRoute(app, projectPersonReads.summary, (request, reply) => resolveIdentity(context.config, request, reply), repository);

  app.get("/api/v1/projects/:projectId/corpus", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const q = query(request);
      const { limit, offset } = parsePage(q, 50);
      return reply.send(await corpusRepository().list(identity, params(request).projectId ?? "", {
        status: optionalString(q.status),
        triageStatus: optionalString(q.triage_status),
        readStatus: optionalString(q.read_status),
        role: optionalString(q.role),
        q: optionalString(q.q),
        limit,
        offset,
      }));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });






  // Folder listing/creation/update/deletion all live in the projectFolders
  // module under this same `/api/v1/projects/:projectId/folders` path.

  registerBuiltInAttentionAdapters();
  const kernel = () => ProjectKernelService.fromConfig(context.config);
  const attention = () => ProjectAttentionService.fromConfig(context.config);
  const overview = () => ProjectOverviewService.fromConfig(context.config);

  const identityOf = (request: FastifyRequest, reply: FastifyReply) => resolveIdentity(context.config, request, reply);
  registerPersonReadRoute(app, projectPersonReads.members, identityOf, () => dbPool(context.config));
  registerPersonReadRoute(app, projectPersonReads.readers, identityOf, () => dbPool(context.config));
  registerPersonReadRoute(app, projectPersonReads.briefVersions, identityOf, kernel);
  registerPersonReadRoute(app, projectPersonReads.activeBrief, identityOf, kernel);
  registerPersonReadRoute(app, projectPersonReads.instructionVersions, identityOf, kernel);
  registerPersonReadRoute(app, projectPersonReads.activeInstruction, identityOf, kernel);
  registerPersonReadRoute(app, projectPersonReads.attention, identityOf, attention);

  registerPersonReadRoute(app, projectPersonReads.overview, (request, reply) => resolveIdentity(context.config, request, reply), overview);
}
