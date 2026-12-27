import type {Pool,PoolClient} from '../../db/pool.js';
import type {FastifyInstance} from 'fastify';
import {z} from 'zod';
import {PROJECT_WATCH_LIMIT,projectWatch,type ProjectUpdateFrame} from '@rainver/protocol';
import type {ModuleContext} from '../../gateway/routeRegistry.js';
import {sseResponseHeaders} from '../../gateway/sse.js';
import {resolveRequestId} from '../../gateway/requestContext.js';
import {introspectIdentity} from '../auth/identity.js';
import {projectReadAccessSql} from '../access/contentAccessSql.js';
import {dbPool,parseBody,resolveIdentity,sendRouteError,type Queryable} from '../routeUtils/common.js';
import {roomConversationReadableSql} from '../rooms/releaseGate.js';

const CHANNEL='rainver_project_live';
/** Queue the same content-free invalidation as the core table triggers. */
export async function notifyProjectChanged(db:Queryable,spaceId:string,projectId:string):Promise<void>{
 await db.query("SELECT pg_notify($1,json_build_object('space_id',$2::text,'project_id',$3::text)::text)",[CHANNEL,spaceId,projectId]);
}

/** What a committed change names (migrations 0018 and 0041): a Project, one Room conversation of it, or a person who may have lost a Space. */
export interface ProjectLiveChange{space_id:string;project_id?:string;session_id?:string;user_id?:string}
type Subscriber={change:(change:ProjectLiveChange)=>void;disconnected:()=>void};
/** One LISTEN connection per server pool, shared by all authorized viewers.
 * No durable content or versions in the bus; reconnect always revalidates. */
const hubs=new WeakMap<Pool,{subscribers:Set<Subscriber>;client:Promise<PoolClient>}>();
export async function subscribeProjectUpdates(pool:Pool,subscriber:Subscriber){
 let hub=hubs.get(pool);
 if(!hub){
  const subscribers=new Set<Subscriber>();
  const client=pool.connect().then(async client=>{
   client.on('notification',message=>{
    if(message.channel!==CHANNEL||!message.payload)return;
    let change:ProjectLiveChange;
    try{change=JSON.parse(message.payload) as ProjectLiveChange}catch{return/* Not a content transport; ignore malformed notifications. */}
    if(typeof change?.space_id==='string')for(const s of subscribers)s.change(change);
   });
   const failed=()=>{for(const s of subscribers)s.disconnected()};
   client.on('error',failed);client.on('end',failed);
   try{await client.query(`LISTEN ${CHANNEL}`);return client}catch(error){client.release(true);throw error}
  });
  hub={subscribers,client};hubs.set(pool,hub);
 }
 const current=hub;current.subscribers.add(subscriber);
 try{await current.client}catch(error){current.subscribers.delete(subscriber);if(hubs.get(pool)===current)hubs.delete(pool);throw error}
 let closed=false;
 return async()=>{
  if(closed)return;closed=true;current.subscribers.delete(subscriber);
  if(!current.subscribers.size&&hubs.get(pool)===current){
   hubs.delete(pool);const client=await current.client;
   try{await client.query(`UNLISTEN ${CHANNEL}`);client.removeAllListeners('notification');client.release(true)}catch{client.release(true)}
  }
 };
}

type Watch={space_id:string;project_id:string};
/** The watched Projects the person reads now, as a member of each one's Space. */
async function readableProjects(db:Queryable,userId:string,watches:readonly Watch[]):Promise<Set<string>>{
 const {rows}=await db.query<Watch>(
  `SELECT watch.space_id,watch.project_id FROM unnest($1::text[],$2::text[]) watch(space_id,project_id)
    WHERE EXISTS (SELECT 1 FROM space_memberships member WHERE member.space_id=watch.space_id AND member.user_id=$3 AND member.status='active')
      AND ${projectReadAccessSql('watch.space_id','watch.project_id','$3')}`,
  [watches.map(w=>w.space_id),watches.map(w=>w.project_id),userId]);
 return new Set(rows.map(row=>projectWatch(row.space_id,row.project_id)));
}
/** Of the changed conversations, those the person reads: the others' ids are not theirs to know. */
async function readableConversations(db:Queryable,userId:string,ids:readonly string[]):Promise<Set<string>>{
 if(!ids.length)return new Set();
 const {rows}=await db.query<{id:string}>(
  `SELECT conversation.id FROM sessions conversation WHERE conversation.id=ANY($1::text[]) AND ${roomConversationReadableSql('conversation','$2')}`,[ids,userId]);
 return new Set(rows.map(row=>row.id));
}

const watchQuery=z.object({watch:z.preprocess(value=>typeof value==='string'?[value]:value,
 z.array(z.string().regex(/^[^:\s]{1,36}:[^:\s]{1,36}$/)).min(1).max(PROJECT_WATCH_LIMIT))});
/** Beyond this many changed conversations at once a Project counts as changed as a whole. */
const NAMED_CONVERSATIONS=100;

/**
 * One stream for every Project a browser shows (`ProjectUpdateFrameSchema`).
 * The session, the Space memberships and each Project's read gate are checked
 * again before anything is said, and every 30 seconds. A Project the person
 * lost is named once as denied and no longer watched; the rest go on. Each
 * 30-second check that finds the session valid ends in a heartbeat, by which
 * the browser knows a quiet stream from a dead one.
 */
export function registerProjectLiveUpdates(app:FastifyInstance,context:ModuleContext){
 const streams=new Set<()=>void|Promise<void>>();let shuttingDown=false;
 app.addHook('preClose',async()=>{shuttingDown=true;await Promise.all([...streams].map(close=>close()))});
 app.get('/api/v1/me/project-updates/stream',async(request,reply)=>{
  const identity=await resolveIdentity(context.config,request,reply);if(!identity)return reply;
  let stop:(()=>Promise<void>)|undefined;
  let timer:ReturnType<typeof setTimeout>|undefined,heartbeat:ReturnType<typeof setInterval>|undefined;
  let closed=false,checking=false,beatDue=false;
  const finish=()=>{if(closed)return;closed=true;streams.delete(finish);clearTimeout(timer);clearInterval(heartbeat);reply.raw.end();return stop?.().catch(()=>{})};
  try{
   const pool=dbPool(context.config);
   const watching=new Map(parseBody(watchQuery,request.query).watch.map(key=>{const [space_id,project_id]=key.split(':') as [string,string];return [key,{space_id,project_id}]}));
   let dirty=new Map<string,{project:boolean;conversations:Set<string>}>();
   const write=(text:string)=>{
    if(closed||reply.raw.destroyed||reply.raw.writableEnded)return;
    // Content-free frames are coalesced; a slow/disconnected viewer reconnects
    // and re-reads rather than accumulating an unbounded output queue.
    if(reply.raw.writableLength>65536){finish();return}
    reply.raw.write(text);
   };
   const send=(frame:ProjectUpdateFrame)=>write(`event: project.${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
   /** Drops what the person no longer reads, all of it when the session ended. */
   const authorize=async()=>{
    const current=await introspectIdentity(context.config,request);
    if(!current.ok&&current.reason!=='denied')throw new Error('Project stream identity unavailable');
    const allowed=current.ok&&current.userId===identity.userId?await readableProjects(pool,identity.userId,[...watching.values()]):new Set<string>();
    for(const [key,watch] of watching)if(!allowed.has(key)){watching.delete(key);send({type:'denied',...watch})}
    if(!watching.size)finish();
   };
   const check=async(beat=false)=>{
    // A check under way says it instead: a browser takes a stream that misses its heartbeats for dead.
    beatDue||=beat;
    if(closed||checking)return;checking=true;
    clearTimeout(timer);timer=undefined;
    const changes=dirty;dirty=new Map();
    try{
     await authorize();if(closed)return;
     const readable=await readableConversations(pool,identity.userId,[...changes].flatMap(([key,change])=>watching.has(key)?[...change.conversations]:[]));
     for(const [key,change] of changes){
      const watch=watching.get(key),conversations=[...change.conversations].filter(id=>readable.has(id));
      if(watch&&(change.project||conversations.length))send({type:'changed',...watch,project:change.project,conversations});
     }
     if(beatDue){beatDue=false;write(': heartbeat\n\n')}
    }catch{finish()}
    finally{checking=false;if((dirty.size||beatDue)&&!closed)schedule()}
   };
   const schedule=()=>{if(!timer&&!checking&&!closed)timer=setTimeout(()=>{timer=undefined;void check()},500)};
   const mark=(key:string)=>{let change=dirty.get(key);if(!change)dirty.set(key,change={project:false,conversations:new Set()});return change};
   stop=await subscribeProjectUpdates(pool,{disconnected:finish,change:change=>{
    // Someone's Space membership moved: only that person is checked again.
    if(change.user_id!==undefined){
     if(change.user_id!==identity.userId)return;
     for(const [key,watch] of watching)if(watch.space_id===change.space_id)mark(key);
    }else{
     const key=projectWatch(change.space_id,change.project_id??'');
     if(!watching.has(key))return;
     const marked=mark(key);
     if(change.session_id===undefined||marked.conversations.size>=NAMED_CONVERSATIONS)marked.project=true;
     else marked.conversations.add(change.session_id);
    }
    if(dirty.size)schedule();
   }});
   if(reply.raw.destroyed||shuttingDown){await stop();if(!reply.raw.destroyed)return reply.code(503).send({error:'Project stream stopping'});return}
   streams.add(finish);reply.hijack();reply.raw.writeHead(200,sseResponseHeaders(resolveRequestId(request)));
   reply.raw.on('close',finish);
   checking=true;
   try{await authorize()}finally{checking=false}
   // Subscribed before the first read of access: no gap between it, these frames and what a reader reads next.
   for(const watch of watching.values())send({type:'ready',...watch});
   if(dirty.size)schedule();
   if(!closed)heartbeat=setInterval(()=>{void check(true)},30000);
  }catch(error){await stop?.();if(reply.raw.headersSent)finish();else return sendRouteError(reply,error)}
 });
}
