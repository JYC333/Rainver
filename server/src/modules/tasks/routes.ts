import {OperationError} from '../systemActions/operations/errors.js';
import {resolveRequestId} from '../../gateway/requestContext.js';
import { InquiryTaskAssociationService } from "../inquiry/taskAssociations.js";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  dbPool,
  jsonBody,
  params,
  resolveIdentity,
} from "../routeUtils/common.js";
import {introspectIdentity} from '../auth/identity.js';
import {sessionActor} from '../systemActions/operations/actor.js';
import {operationRuntime} from '../systemActions/operations/runtime.js';
import { PgTaskRepository } from "./repository.js";
import { registerPersonReadRoute } from "../systemActions/personReadEntry.js";
import { taskPersonReads } from "./personReads.js";
import { inquiryPersonReads } from "../inquiry/personReads.js";
import { registerOperationAdapters } from "../systemActions/operations/routeAdapter.js";
import { PgPlanRepository } from "../plans/repository.js";

export function registerRoutes(app: FastifyInstance, context: ModuleContext): void {
  const repository = () => new PgTaskRepository(dbPool(context.config), context.config);
  // Formal adapters: identity, transport key and the typed envelope only.
  registerOperationAdapters(app, context.config, [
    { method: "POST", url: "/api/v1/tasks", operation: "task.create" },
    { method: "PATCH", url: "/api/v1/tasks/:taskId", operation: "task.update", params: { taskId: "task_id" } },
    { method: "POST", url: "/api/v1/tasks/:taskId/evaluations", operation: "task.evaluation.record", params: { taskId: "task_id" } },
    { method: "POST", url: "/api/v1/tasks/:taskId/plan-requests", operation: "task.plan.request", params: { taskId: "task_id" } },
    { method: "POST", url: "/api/v1/tasks/:taskId/runs", operation: "task.run.create", params: { taskId: "task_id" } },
    { method: "POST", url: "/api/v1/boards", operation: "board.create" },
    { method: "PATCH", url: "/api/v1/boards/:boardId", operation: "board.update", params: { boardId: "board_id" } },
  ]);

  registerPersonReadRoute(app, inquiryPersonReads.taskThreads, (request, reply) => resolveIdentity(context.config, request, reply),
    () => new InquiryTaskAssociationService(dbPool(context.config)));
  for (const entry of [taskPersonReads.boards, taskPersonReads.board, taskPersonReads.boardTasks, taskPersonReads.list, taskPersonReads.mine, taskPersonReads.get,
    taskPersonReads.artifacts, taskPersonReads.proposals, taskPersonReads.evaluations, taskPersonReads.runs]) {
    registerPersonReadRoute(app, entry, (request, reply) => resolveIdentity(context.config, request, reply), repository);
  }

  for(const [method,url,id] of [
    ['DELETE','/api/v1/tasks/:taskId','task.delete'],
    ['POST','/api/v1/tasks/:taskId/status','task.set_status'],
    ['POST','/api/v1/tasks/:taskId/space-board-placement','task.place_in_space_board'],
  ] as const) app.route({method,url,config:{operation:id},handler:async(request,reply)=>{
    const requestId=resolveRequestId(request);
    reply.header('cache-control','private, no-store');
    const resolved=await introspectIdentity(context.config,request,reply);
    if(!resolved.ok){
      const error=resolved.reason==='denied'
        ?new OperationError(resolved.statusCode===401?'authentication_required':'operation_not_found',resolved.statusCode===401?401:404)
        :new OperationError('operation_temporarily_unavailable',503,true);
      return reply.code(error.httpStatus).send(error.body(requestId));
    }
    let body:Record<string,unknown>;
    try{body=request.body===undefined?{}:jsonBody(request);}
    catch{return reply.code(422).send(new OperationError('operation_invalid_input',422).body(requestId));}
    if(Object.hasOwn(body,'task_id'))return reply.code(422).send(new OperationError('operation_invalid_input',422).body(requestId));
    const key=request.headers['idempotency-key'];
    const result=await(await operationRuntime(context.config)).execute(id,{...body,task_id:params(request).taskId},
      sessionActor({spaceId:resolved.spaceId,userId:resolved.userId}),requestId,typeof key==='string'?key:undefined);
    return reply.code(result.http_status).send(result.body);
  }});

  registerPersonReadRoute(app, taskPersonReads.plan, (request, reply) => resolveIdentity(context.config, request, reply),
    () => new PgPlanRepository(dbPool(context.config), context.config));

}
