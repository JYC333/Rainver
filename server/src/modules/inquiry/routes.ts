import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { inquiryPersonReads } from "./personReads.js";
import {registerInquiryOperationRoutes} from './operationRoutes.js';
import {registerThreadCreationOperationRoutes} from './threadCreationOperationRoutes.js';
import { InquiryTaskAssociationService } from "./taskAssociations.js";
import { InquiryProblemEngineService } from "./problemEngineService.js";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool,
  HttpError,
  intQuery,
  optionalString,
  params,
  query,
  requiredString,
  resolveIdentity,
  sendRouteError,
} from "../routeUtils/common.js";
import { InquiryThreadService } from "./threadService.js";
import { InquiryIterationService } from "./iterationService.js";
import { InquirySignalService } from "./signalService.js";
import { registerInquiryProjectIntegration } from "./projectIntegration.js";
import { InquiryGraphService } from "./graphService.js";
import { inquiryRetrievalRegistry } from "./retrievalAdapter.js";
import { RetrievalSearchService } from "../retrieval/index.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  registerInquiryProjectIntegration();
  registerInquiryOperationRoutes(app,context);
  const threads = () => InquiryThreadService.fromConfig(context.config);
  const iterations = () => InquiryIterationService.fromConfig(context.config);
  const signals = () => InquirySignalService.fromConfig(context.config);
  const graphs = () => InquiryGraphService.fromConfig(context.config);

  const problems = () => new InquiryProblemEngineService(dbPool(context.config));
  registerPersonReadRoute(app, inquiryPersonReads.problem, (request, reply) => resolveIdentity(context.config, request, reply), problems);
  // Shared with the personal Assistant (`inquiry.workspace_threads`): the same read, body and refusals.
  registerPersonReadRoute(app, inquiryPersonReads.workspaceThreads, (request, reply) => resolveIdentity(context.config, request, reply),
    () => dbPool(context.config));
  // Shared with the personal Assistant (`inquiry.workspace_access`): the same read, body and refusals.
  registerPersonReadRoute(app, inquiryPersonReads.workspaceAccess, (request, reply) => resolveIdentity(context.config, request, reply),
    () => dbPool(context.config));
  const taskAssociations=()=>new InquiryTaskAssociationService(dbPool(context.config));
  // Shared with the personal Assistant (`inquiry.threads.tasks`): the same read, body and refusals.
  registerPersonReadRoute(app, inquiryPersonReads.threadTasks, (request, reply) => resolveIdentity(context.config, request, reply), taskAssociations);
  // Shared with the personal Assistant (`inquiry.threads.tasks.result`): the same read, body and refusals.
  registerPersonReadRoute(app, inquiryPersonReads.threadTaskResult, (request, reply) => resolveIdentity(context.config, request, reply), taskAssociations);
  registerPersonReadRoute(app, inquiryPersonReads.threads, (request, reply) => resolveIdentity(context.config, request, reply), threads);

  registerThreadCreationOperationRoutes(app,context);

  registerPersonReadRoute(app, inquiryPersonReads.thread, (request, reply) => resolveIdentity(context.config, request, reply), threads);


  registerPersonReadRoute(app, inquiryPersonReads.iterations, (request, reply) => resolveIdentity(context.config, request, reply), iterations);

  registerPersonReadRoute(app, inquiryPersonReads.revisions, (request, reply) => resolveIdentity(context.config, request, reply), iterations);



  registerPersonReadRoute(app, inquiryPersonReads.openSteps, (request, reply) => resolveIdentity(context.config, request, reply), iterations);

  registerPersonReadRoute(app, inquiryPersonReads.steps, (request, reply) => resolveIdentity(context.config, request, reply), iterations);


  registerPersonReadRoute(app, inquiryPersonReads.workEvents, (request, reply) => resolveIdentity(context.config, request, reply), iterations);







  registerPersonReadRoute(app, inquiryPersonReads.focus, (request, reply) => resolveIdentity(context.config, request, reply), threads);



  app.get("/api/v1/projects/:projectId/inquiry/signals", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const threadId = query(request).thread_id;
      return reply.send(await signals().listAllSignals(identity, projectId, threadId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/inquiry/candidates", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const status = query(request).status;
      return reply.send(await signals().listCandidates(identity, projectId, status));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/inquiry/candidates/:candidateId", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const p = params(request);
      const projectId = requiredString(p.projectId, "project_id");
      const candidateId = requiredString(p.candidateId, "candidate_id");
      return reply.send(await signals().getCandidate(identity, projectId, candidateId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });




  app.get("/api/v1/projects/:projectId/inquiry/review-packets/:packetId", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const p = params(request);
      const projectId = requiredString(p.projectId, "project_id");
      const packetId = requiredString(p.packetId, "packet_id");
      return reply.send(await signals().getReviewPacket(identity, projectId, packetId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });


  app.get("/api/v1/projects/:projectId/inquiry/delta-briefs/:briefId",async(request,reply)=>{
    const identity=await resolveIdentity(context.config,request,reply);if(!identity)return reply;
    try{const p=params(request),brief=await signals().latestDeltaBrief(identity,requiredString(p.projectId,"project_id"),requiredString(p.briefId,"brief_id"));if(!brief)throw new HttpError(404,"Brief not found");return reply.send(brief);}catch(error){return sendRouteError(reply,error);}
  });
  app.get("/api/v1/projects/:projectId/inquiry/delta-briefs/latest", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      return reply.send(await signals().latestDeltaBrief(identity, projectId));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });


  // Unified read plane: the Inquiry domain
  // adapter feeds the shared zero-LLM retrieval engine's rebuildable
  // Resource/Search projection. Space-wide search, filtered to the requested
  // Project — a candidate is only returned when both the Project and the
  // Thread's own `revalidate` gate agree it is readable right now.
  app.get("/api/v1/projects/:projectId/inquiry/search", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const q = optionalString(query(request).q);
      if (!q) throw new HttpError(422, "q is required");
      const projectThreads = await threads().listThreads(identity, projectId);
      const projectThreadIds = new Set(projectThreads.map((thread) => thread.id as string));
      const search = new RetrievalSearchService(dbPool(context.config), inquiryRetrievalRegistry);
      const result = await search.search({
        spaceId: identity.spaceId,
        viewerUserId: identity.userId,
        query: q,
        objectTypes: ["inquiry_thread"],
        maxResults: 50,
      });
      return reply.send({
        ...result,
        items: result.items.filter((item) => projectThreadIds.has(item.object_id)),
      });
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  app.get("/api/v1/projects/:projectId/inquiry/graph", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const limit = graphLimit(query(request).limit);
      return reply.send(await graphs().getInquiryGraph(identity, projectId, { limit }));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });

  // Combined Project graph composer: unions the Inquiry
  // producer with the existing space_objects/object_relations projection for
  // this Project. Lives here (not modules/graph or modules/projects) because
  // Inquiry is currently the only non-space_objects producer; move ownership
  // to a shared composer once a second domain (Decision, Experiment) needs
  // the same union.
  app.get("/api/v1/projects/:projectId/graph/combined", async (request, reply) => {
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const projectId = requiredString(params(request).projectId, "project_id");
      const limit = graphLimit(query(request).limit);
      return reply.send(await graphs().getCombinedProjectGraph(identity, projectId, { limit }));
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
}

function graphLimit(value: string | undefined): number {
  const limit = intQuery(value, 300);
  if (limit === null || limit < 1 || limit > 2000) {
    throw new HttpError(422, "limit must be between 1 and 2000");
  }
  return limit;
}
