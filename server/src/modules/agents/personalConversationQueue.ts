import { createHash } from "node:crypto";
import type { ConversationInputPart } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { JobDeferredError, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { conversationTurnTaken } from "../sessions/conversationRuntimeSessionRepository.js";
import { isTransientDatabaseError } from "../../db/postgresErrors.js";
import { PersonalSendBusy, withPersonalSendTransaction } from "./personalSendTransaction.js";
import { queuePrivateParticipant } from "./chatOperations.js";
import { createPersonalAssistantSession, personalAssistantSpace, lockPersonalAssistant, personalAssistantSession, queuePersonalAssistantText } from "./personalAssistant.js";
import { editRoster, eligibleParticipant, readRoster, recipients, type Scope, type Roster } from "./privateParticipants.js";

const RELEASE = "personal_conversation_release";
type Send = { request_id:string; position:number; target_id:string; content:string; status:string; digest:string; run_id:string|null };
type Body = { text:string; request_id:string; session_id?:string; input_parts:ConversationInputPart[];
  literal?:true; typed_end?:number; queue?:boolean; after_run_id?:string; routing_revision?:string; participant_revision?:string; withdraw?:string };

// A queued follow-up belongs to the preceding send, never to whichever
// unrelated turn happens to finish before a recovery worker restarts.
async function predecessor(db: Queryable, scope: Scope) {
  return (await db.query<{id:string; delivered:boolean}>(
    `SELECT r.id, r.status IN ('succeeded','degraded') AND EXISTS (
       SELECT 1 FROM (SELECT status, metadata_json FROM run_events
         WHERE run_id=r.id AND space_id=r.space_id AND event_type='chat_completed'
         ORDER BY event_index DESC LIMIT 1) e
       JOIN messages m ON m.space_id=r.space_id AND m.run_id=r.id AND m.session_id=r.session_id
         AND m.id=e.metadata_json->>'assistant_message_id' AND m.role='assistant' AND m.content ~ '[^[:space:]]'
       WHERE e.status='succeeded'
     ) AS delivered FROM runs r
     WHERE r.space_id=$1 AND r.owner_user_id=$2 AND r.visibility='private' AND r.project_id IS NULL
       AND r.model_override_json->'chat_turn'->>'schema_version'='chat_turn.v1'
       AND (r.session_id=$3 OR EXISTS (SELECT 1 FROM personal_conversation_sends s
         WHERE s.session_id=$3 AND s.target_id=r.session_id AND s.run_id=r.id))
     ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,
    [scope.spaceId,scope.userId,scope.sessionId])).rows[0];
}

export async function personalBusy(db:Queryable, scope:Scope, roster:Roster) {
  for (const id of [scope.sessionId,...roster.members.map(m=>m.sessionId)]) {
    if (await conversationTurnTaken(db,scope.spaceId,id)) return true;
  }
  return false;
}

export async function pendingPersonal(db:Queryable, scope:Scope) {
  return (await db.query<Send>(`SELECT * FROM personal_conversation_sends
    WHERE space_id=$1 AND session_id=$2 AND status IN ('queued','failed')
    ORDER BY created_at,request_id,position`,[scope.spaceId,scope.sessionId])).rows;
}

async function dispatch(db:Queryable,config:ServerConfig,scope:Scope,roster:Roster,
  send:Pick<Send,'request_id'|'target_id'|'position'|'content'>,parts:ConversationInputPart[]) {
  if (roster.members.length && !roster.hostId) throw new HttpError(409,"Participant Host unavailable");
  let turn;
  if (send.target_id === scope.sessionId) {
    turn = await queuePersonalAssistantText(db,config,scope.userId,send.content,{
      sessionId:scope.sessionId,requestId:send.request_id,inputParts:parts,hostId:roster.members.length ? roster.hostId : undefined,
    });
  } else {
    const member = roster.members.find(m=>m.sessionId===send.target_id);
    if (!member || !roster.hostId || parts.length) throw new HttpError(409,"Participant unavailable or unsupported input");
    await eligibleParticipant(db,scope,member.id,member.name);
    turn = await queuePrivateParticipant(db,config,{...scope,sessionId:member.sessionId,agentId:member.id,
      profileId:member.profileId,hostId:roster.hostId,text:send.content});
  }
  if (!turn) throw new HttpError(422,"No eligible personal assistant model is available");
  await db.query(`UPDATE personal_conversation_sends SET status='sent',content=NULL,run_id=$4
    WHERE session_id=$1 AND request_id=$2 AND position=$3`,[scope.sessionId,send.request_id,send.position,turn.run_id]);
  return {run_id:turn.run_id};
}

// Splice the unsent suffix out under the account lock. Its first job still
// points to the original Run, a previous send, or the last delivered position
// of this same request. Never substitute the latest (possibly unrelated) Run.
async function withdrawPersonal(db: Queryable, scope: Scope, request: string) {
  const removed = await db.query<{position:number; status:string}>(`
    SELECT position,status FROM personal_conversation_sends
      WHERE session_id=$1 AND request_id=$2 AND status IN ('queued','failed')
      ORDER BY position FOR UPDATE`, [scope.sessionId, request]);
  if (!removed.rowCount) throw new HttpError(409,"Message already released");
  const first = removed.rows.find(row => row.status === "queued");
  if (first) {
    await db.query(`WITH link AS (
      SELECT payload_json - 'session_id' - 'request_id' - 'position' AS predecessor
        FROM jobs WHERE space_id=$1 AND user_id=$2 AND job_type=$3
          AND payload_json->>'session_id'=$4 AND payload_json->>'request_id'=$5
          AND payload_json->>'position'=$6
    )
    UPDATE jobs j SET payload_json=(j.payload_json - 'after_request' - 'after_position') || link.predecessor,
                      updated_at=now()
      FROM link WHERE j.space_id=$1 AND j.user_id=$2 AND j.job_type=$3
        AND j.payload_json->>'session_id'=$4 AND j.payload_json->>'after_request'=$5
        AND j.payload_json->>'request_id'<>$5 AND j.status IN ('pending','claimed','running')`,
      [scope.spaceId, scope.userId, RELEASE, scope.sessionId, request, String(first.position)]);
  }
  await db.query(`UPDATE personal_conversation_sends SET status='withdrawn',content=NULL
    WHERE session_id=$1 AND request_id=$2 AND status IN ('queued','failed')`, [scope.sessionId,request]);
}

export async function sendPersonal(db:Queryable,config:ServerConfig,userId:string,body:Body) {
  await lockPersonalAssistant(db,userId);
  let session = await personalAssistantSession(db,userId,body.session_id,422);
  if (!session && body.participant_revision === "initial") {
    const space = await personalAssistantSpace(db,userId);
    if (!space) throw new HttpError(404, "Personal Space unavailable");
    session = await createPersonalAssistantSession(db,space,userId);
  }
  if (!session) {
    if (body.queue || body.participant_revision || body.withdraw || (body.routing_revision && body.routing_revision !== "initial")) throw new HttpError(409,"Conversation unavailable");
    const first = await queuePersonalAssistantText(db,config,userId,body.text,{requestId:body.request_id,inputParts:body.input_parts});
    if (!first) throw new HttpError(422,"No eligible personal assistant model is available");
    return {run_id:first.run_id};
  }
  const scope = {sessionId:session.id,spaceId:session.space_id,userId};
  const roster = await readRoster(db,scope);
  // Preserve existing request digests when a client supplied no typed boundary.
  const digest = createHash("sha256").update(JSON.stringify([
    body.text, body.input_parts, body.participant_revision, body.withdraw,
    ...(body.literal ? [true] : []), ...(body.typed_end ? [body.typed_end] : []),
  ])).digest("hex");
  const prior = (await db.query<Send>("SELECT * FROM personal_conversation_sends WHERE session_id=$1 AND request_id=$2 AND position=0",
    [session.id,body.request_id])).rows[0];
  if (prior) {
    if (prior.digest!==digest) throw new HttpError(409,"This request already contains a different message");
    return prior.run_id ? {run_id:prior.run_id} : {status:prior.status};
  }
  // Legacy and first-turn receipts predate the queue row.
  if ((await db.query(`SELECT 1 FROM messages WHERE session_id=$1 AND user_id=$2 AND role='user'
      AND metadata_json->>'personal_request_id'=$3`,[session.id,userId,body.request_id])).rowCount) {
    if (body.participant_revision || body.withdraw) throw new HttpError(409,"Request already used");
    const priorTurn = await queuePersonalAssistantText(db,config,userId,body.text,{sessionId:session.id,
      requestId:body.request_id,inputParts:body.input_parts});
    return {run_id:priorTurn!.run_id};
  }
  const pending = await pendingPersonal(db,scope);
  const busy = await personalBusy(db,scope,roster) || pending.some(item=>item.status==="queued");
  const save = (target:string,position:number,status:string) => db.query(
    `INSERT INTO personal_conversation_sends(space_id,session_id,request_id,position,digest,target_id,status,content)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[session.space_id,session.id,body.request_id,position,digest,target,status,status==="queued"?body.text:null]);
  if (body.withdraw) {
    await withdrawPersonal(db,scope,body.withdraw);
    await save(session.id,0,"changed");
    return {status:"changed"};
  }
  if (body.participant_revision) {
    if (busy || body.input_parts.length || roster.revision!==body.participant_revision)
      throw new HttpError(409,"Reload participants and wait for pending turns");
    await editRoster(db,config,scope,roster,body.text);
    await save(session.id,0,"changed");
    return {status:"changed"};
  }
  if (roster.revision !== (body.routing_revision ?? "initial"))
    throw new HttpError(409,"Participants changed. Check the chair before resending.");
  const targets = recipients(session.id,roster,body.text,body.literal ? body.typed_end ?? 0 : undefined);
  if (busy && !body.queue) throw new HttpError(409,"The previous conversation turn is still in progress");
  if (body.queue && body.after_run_id) {
    const latest = await predecessor(db,scope);
    if (latest?.id!==body.after_run_id || (!busy && !latest.delivered))
      throw new HttpError(409,"Check the preceding reply before resending");
  }
  if (body.input_parts.length && (busy || targets.length>1 || targets[0]!==session.id))
    throw new HttpError(422,"Only text can be queued or sent to participants");
  if (pending.length+targets.length>50) throw new HttpError(409,"Conversation queue full");
  let previous: Pick<Send,"request_id"|"position"> | undefined = pending.filter(item=>item.status==="queued").at(-1);
  let receipt;
  for (const [position,target_id] of targets.entries()) {
    await save(target_id,position,"queued");
    if (!busy && !position) receipt = await dispatch(db,config,scope,roster,
      {request_id:body.request_id,position,target_id,content:body.text},body.input_parts);
    else {
      const after = previous ? {after_request:previous.request_id,after_position:previous.position}
        : {after_run:(await predecessor(db,scope))?.id};
      await new PgJobQueueRepository(db).enqueue({job_type:RELEASE,space_id:scope.spaceId,user_id:userId,
        payload:{session_id:session.id,request_id:body.request_id,position,...after},scheduled_at:new Date(Date.now()+2000)});
    }
    previous = {request_id:body.request_id,position};
  }
  return receipt ?? {status:"queued"};
}

async function releasePersonal(db:Queryable,config:ServerConfig,scope:Scope,requestId:string,position:number,
  jobId:string) {
  await lockPersonalAssistant(db,scope.userId);
  const session = await personalAssistantSession(db,scope.userId,scope.sessionId);
  if (!session || session.space_id!==scope.spaceId) throw new HttpError(404,"Conversation unavailable");
  const pending = (await pendingPersonal(db,scope)).filter(item=>item.status==="queued");
  const send = pending.find(item=>item.request_id===requestId && item.position===position);
  if (!send) return;
  const roster = await readRoster(db,scope);
  if (send!==pending[0] || await personalBusy(db,scope,roster)) throw new JobDeferredError("Conversation busy",3000);
  // A worker can have claimed the job before a withdrawal changed its link.
  const payload = (await db.query<{payload_json:Record<string,unknown>}>(`
    SELECT payload_json FROM jobs WHERE id=$1 AND space_id=$2 AND user_id=$3 AND job_type=$4
      AND payload_json->>'session_id'=$5 AND payload_json->>'request_id'=$6 AND payload_json->>'position'=$7`,
    [jobId,scope.spaceId,scope.userId,RELEASE,scope.sessionId,requestId,String(position)])).rows[0]?.payload_json;
  if (!payload) throw new Error("Missing private conversation job");
  const expected = typeof payload.after_request === "string"
    ? (await db.query<{run_id:string}>(`SELECT run_id FROM personal_conversation_sends
        WHERE session_id=$1 AND request_id=$2 AND position=$3 AND status='sent'`,
        [scope.sessionId,payload.after_request,payload.after_position])).rows[0]?.run_id : payload.after_run;
  const prior = await predecessor(db,scope);
  await db.query("SAVEPOINT personal_release");
  try {
    if (!prior?.delivered || prior.id!==expected) throw new HttpError(409,"Review the preceding turn before sending");
    await dispatch(db,config,scope,roster,send,[]);
    await db.query("RELEASE SAVEPOINT personal_release");
  } catch (error) {
    if (error instanceof PersonalSendBusy || isTransientDatabaseError(error)) throw error;
    await db.query("ROLLBACK TO SAVEPOINT personal_release");
    await db.query(`UPDATE personal_conversation_sends SET status='failed'
      WHERE session_id=$1 AND request_id=$2 AND position=$3`,[scope.sessionId,requestId,position]);
  }
}

export function registerPersonalRelease(registry:JobHandlerRegistry,config:ServerConfig) {
  if (!config.databaseUrl) return;
  const pool = getDbPool(config.databaseUrl);
  registry.register(RELEASE,async job=>{
    const {session_id,request_id,position}=job.payload;
    if (!job.user_id || typeof session_id!=="string" || typeof request_id!=="string" || typeof position!=="number")
      throw new Error("Invalid private conversation job");
    const scope = {spaceId:job.space_id,userId:job.user_id,sessionId:session_id};
    await withPersonalSendTransaction(pool,tx=>releasePersonal(tx,config,scope,request_id,position,job.job_id)).catch((error:unknown)=>{
      // Contention says nothing about the message: it stays queued and no attempt is spent.
      if (error instanceof PersonalSendBusy) throw new JobDeferredError("Conversation busy",3000);
      throw error;
    });
    return null;
  });
}
