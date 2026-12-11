import {registerOperationAdapters} from '../../systemActions/operations/routeAdapter.js';
import type {FastifyInstance} from 'fastify';
import type {ModuleContext} from '../../../gateway/routeRegistry.js';
import {introspectIdentity} from '../../auth/identity.js';
import {sessionActor} from '../../systemActions/operations/actor.js';
import {operationRuntime} from '../../systemActions/operations/runtime.js';
import {canRequestDeepReadingCancel} from './operations.js';
import {z} from 'zod';
import {IdSchema,ProjectDeepReadListSchema} from '@rainver/protocol';
import {resolveIdentity,params,dbPool,sendRouteError,HttpError} from '../../routeUtils/common.js';
import {favoriteList,readDeepOperations,deepReadingPurposes,favoriteStatus} from './service.js';
export function registerDeepReadingRoutes(app:FastifyInstance,context:ModuleContext){
 registerOperationAdapters(app,context.config,[{method:'POST',url:'/api/v1/spaces/:spaceId/projects/:projectId/reading/items/:itemId/deep-reads',operation:'reading.deep_read.start',spaceParam:'spaceId',params:{projectId:'project_id',itemId:'item_id'}},{method:'POST',url:'/api/v1/spaces/:spaceId/projects/:projectId/reading/deep-reads/:operationId/cancel',operation:'reading.deep_read.cancel',spaceParam:'spaceId',params:{projectId:'project_id',operationId:'operation_id'}},{method:'POST',url:'/api/v1/spaces/:spaceId/projects/:projectId/reading/items/:itemId/favorite',operation:'reading.favorite.set',spaceParam:'spaceId',params:{projectId:'project_id',itemId:'item_id'}}]);
 const base='/api/v1/spaces/:spaceId/projects/:projectId/reading';
 app.get(base+'/deep-reads/:operationId/cancel-eligibility',async(req,reply)=>{
  reply.header('cache-control','private, no-store');
  const p=params(req);
  const identity=await introspectIdentity(context.config,req,reply,String(p.spaceId));
  if(!identity.ok){
   const status=identity.reason==='denied'?(identity.statusCode===401?401:404):503;
   return reply.code(status).send();
  }
  if(p.spaceId!==identity.spaceId)return reply.code(404).send();
  try{
   const registration=(await operationRuntime(context.config)).registrations.get('reading.deep_read.cancel');
   if(!registration)throw new Error('Deep reading cancellation is unavailable');
   const can_request_cancel=await canRequestDeepReadingCancel(
    dbPool(context.config),context.config,registration,
    {space_id:identity.spaceId,project_id:String(p.projectId),operation_id:String(p.operationId)},sessionActor(identity),
   );
   return reply.send({can_request_cancel});
  }catch(error){
   const failure=error as {httpStatus?:number;statusCode?:number};
   if([403,404].includes(failure.httpStatus??failure.statusCode??0))return reply.send({can_request_cancel:false});
   return sendRouteError(reply,error);
  }
 });
 for(const [method,path,operation] of [['GET','/items/:itemId/favorite','favoriteStatus'],['GET','/items/:itemId/purposes','purposes'],['GET','/favorites','favorites'],['GET','/deep-reads','list'],['GET','/deep-reads/:operationId','read']] as const){
  app.route({method,url:base+path,handler:async(req,reply)=>{const identity=await resolveIdentity(context.config,req,reply);if(!identity)return reply;try{
   const p=params(req);if(p.spaceId!==identity.spaceId)throw new HttpError(404,'Project reading not found');const db=dbPool(context.config),projectId=String(p.projectId),offset=Number((req.query as {offset?:string})?.offset??0);
   if(operation==='favoriteStatus')return reply.send(await favoriteStatus(db,identity,projectId,String(p.itemId)));
   if(operation==='purposes'){
    const query=req.query as Record<string,unknown>|undefined;
    const exact=query&&['goal_id','version_id','connection_id'].some(key=>key in query)
     ? z.object({goal_id:IdSchema,version_id:IdSchema,connection_id:IdSchema}).safeParse(query) : undefined;
    if(exact&&!exact.success)throw new HttpError(422,'Invalid historical purpose');
    return reply.send(await deepReadingPurposes(db,identity,projectId,String(p.itemId),exact?.data));
   }
   if(operation==='favorites')return reply.send(await favoriteList(db,identity,projectId,offset));
   return reply.send(ProjectDeepReadListSchema.parse(await readDeepOperations(db,identity,projectId,operation==='read'?String(p.operationId):undefined,offset)));
  }catch(e){return sendRouteError(reply,e);}}});
 }
}
