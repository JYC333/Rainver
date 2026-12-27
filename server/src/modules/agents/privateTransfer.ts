import { createHash, randomUUID } from "node:crypto";
import { transferText, type AssistantPreview, type AssistantTransfer } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { lockActivePerson } from "../access/activePerson.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { lockProjectAudience } from "../projects/access.js";
import { conversationAudienceSummary } from "../rooms/conversationAudience.js";
import { PgRoomRepository } from "../rooms/repository.js";
import { hasQueuedRoomMessage, lockRoomConversationQueue } from "../rooms/messageQueueState.js";
import { RoomMutationError } from "../rooms/roomMutationError.js";
import { conversationTurnTaken, PgConversationRuntimeSessionRepository } from "../sessions/conversationRuntimeSessionRepository.js";
import { RoomService } from "../rooms/service.js";
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import { visibleRoomTranscriptSql } from "../sessions/messagePath.js";
import { historyRecordWithheld, messageOutputRef, personalHistoryWithheld } from "./personalModelSources.js";
import { releasableModelOutputRuns } from "./modelOutputRelease.js";
import { hidden, OperationError } from "../systemActions/operations/errors.js";

const conflict = () => new OperationError("operation_conflict",409,false,"sessions");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function privateProject(db:Queryable,user:string,id:string) {
  const project = (await db.query<{space_id:string;name:string}>(
    `SELECT p.space_id,p.name FROM projects p JOIN space_memberships m
       ON m.space_id=p.space_id AND m.user_id=$2 AND m.status='active'
     WHERE p.id=$1 AND p.status='active' AND p.deleted_at IS NULL
       AND ${projectReadAccessSql("p.space_id","p.id","$2")} FOR SHARE OF p`,[id,user])).rows[0];
  if (!project) throw hidden();
  await lockProjectAudience(db,project.space_id,id);
  await lockActivePerson(db,project.space_id,user);
  if (!(await db.query(`SELECT 1 WHERE ${projectReadAccessSql("$1","$2","$3")}`,[project.space_id,id,user])).rowCount) throw hidden();
  return project;
}

// A person can select their own words and clean, settled Assistant replies.
// Account-derived replies visible to the person need not be releasable to
// another model. Recheck the actual rows both at review and at confirmation.
async function checkExcerpt(db:Queryable,user:string,home:string,{session_id,history}:AssistantTransfer) {
  if(!history.length) return;
  const messages=(await db.query<{
    id:string; role:string; content:string; run_id:string|null; metadata_json:unknown;
  }>(`SELECT m.id,m.role,m.content,m.run_id,m.metadata_json FROM messages m
      WHERE m.space_id=$1 AND m.session_id=$2 AND m.id=ANY($3::varchar[])
        AND ((m.role='user' AND m.user_id=$4 AND m.sender_agent_id IS NULL) OR m.role='assistant')
        AND ${visibleRoomTranscriptSql({alias:"m",spaceParam:"$1",sessionParam:"$2"})}
      ORDER BY m.path_depth FOR SHARE OF m`,[home,session_id,history.map(row=>row.id),user])).rows;
  if(messages.length!==history.length || messages.some((m,index)=>{
    const chosen=history[index]!;
    return m.id!==chosen.id || m.content!==chosen.content || m.role!==chosen.role;
  })) throw hidden();
  const replies=messages.filter(m=>m.role==="assistant");
  if(!replies.length) return;
  const filter=await personalHistoryWithheld(db,{spaceId:home,sessionId:session_id});
  const clean=await releasableModelOutputRuns(db,home,replies.flatMap(m=>m.run_id?[m.run_id]:[]));
  if(!filter || replies.some(m=>!m.run_id || !clean.has(m.run_id) || filter.personalRuns.has(m.run_id)
    || historyRecordWithheld(filter,{runId:m.run_id,outputRef:messageOutputRef(m.metadata_json)}))) throw hidden();
}

// Resolve from the Room's own Space and membership, never from the personal
// receipt Space. Pin the same Room, conversation and audience as the send.
export async function transferScope(db:Queryable,user:string,home:string,target:AssistantTransfer["target"]) {
  const {space_id:space,project_id,room_id,conversation_id,agent_id}=target;
  // Same order as queue release and chair changes. In particular never
  // wait for a queue holder while holding its Room or session row.
  await lockRoomConversationQueue(db,space,conversation_id);
  const project=await privateProject(db,user,project_id);
  if(project.space_id!==space) throw hidden();
  const rooms=new PgRoomRepository(db);
  const room=await rooms.getVisibleRoom(space,user,room_id,true);
  if(!room || room.project_id!==project_id) throw hidden();
  const session=await rooms.getConversation(space,room_id,conversation_id,user);
  if(!session || session.project_id!==project_id) throw hidden();
  await new PgConversationRuntimeSessionRepository(db).lockConversation(space,conversation_id);
  const binding=(await db.query<{host:string;host_id:string;version:string}>(
    `SELECT h.name AS host,h.id AS host_id,s.xmin::text AS version
     FROM sessions s JOIN conversation_execution_contexts c ON c.session_id=s.id AND c.space_id=s.space_id
     JOIN hosts h ON h.id=c.execution_host_id
     WHERE s.id=$1 AND s.status='active' AND c.state='initialized' FOR UPDATE OF s`,[conversation_id])).rows[0];
  if(!binding) throw conflict();
  const execution=new PgConversationExecutionContextRepository(db);
  const context={id:conversation_id,space_id:space,room_id,project_id,project_folder_id:room.project_folder_id};
  const snapshot=await execution.participationSnapshot(context);
  const members=await rooms.listAgentMembers(space,room_id,user);
  const chairId=await rooms.conversationChair(space,conversation_id) ?? members.find(m=>m.role==="manager")?.agent_id;
  const chair=members.find(m=>m.agent_id===chairId);
  const recipient=members.find(m=>m.agent_id===agent_id);
  if(!chair || !recipient) throw hidden();
  for(const agent of new Set([agent_id,chair.agent_id])) {
    if(!snapshot.participant_agent_ids.includes(agent) || !await execution.canAgentParticipate(context,agent,user)) throw hidden();
  }
  const audience=await conversationAudienceSummary(db,space,room,conversation_id);
  if(!audience.user_ids.includes(user)) throw hidden();
  // Tuple versions distinguish removal/re-entry even when identities and
  // display names are identical. Unrelated user content is never serialized.
  const people=(await db.query<{display_name:string}>(
    `SELECT u.id,u.display_name,u.status AS account,
      sm.xmin::text AS membership,pm.xmin::text AS project,rm.xmin::text AS room,
      am.xmin::text AS audience
     FROM users u LEFT JOIN space_memberships sm ON sm.user_id=u.id AND sm.space_id=$1
     LEFT JOIN project_members pm ON pm.project_id=$2 AND pm.user_id=u.id
     LEFT JOIN room_user_members rm ON rm.room_id=$3 AND rm.user_id=u.id
     LEFT JOIN room_conversation_audience_members am ON am.session_id=$4 AND am.user_id=u.id
     WHERE u.id=ANY($5::varchar[]) ORDER BY u.id`,[space,project_id,room_id,conversation_id,audience.user_ids])).rows;
  const source=(await db.query(`SELECT xmin::text FROM space_memberships WHERE space_id=$1 AND user_id=$2 AND status='active'`,[home,user])).rows;
  const labels={project:project.name,room:room.title ?? "",conversation:session.title ?? "",
    audience:people.map(row=>row.display_name),restricted:audience.restricted,
    recipient:recipient.agent_name,chair:chair.agent_name,host:binding.host};
  const admission=digest([people.map(({display_name,...authority})=>authority),source,chair.id,recipient.id,room.roster_revision,binding.host_id]);
  return {...labels,admission,revision:digest([labels,binding,snapshot,admission])};
}

export async function transferPrivate(db:Queryable,config:ServerConfig,user:string,home:string,input:AssistantTransfer,previewId?:string) {
  const {session_id,target,history}=input;
  const content=transferText(input);
  if(content.length>16000 || new Set(history.map(row=>row.id)).size!==history.length) throw new OperationError("operation_invalid_input",422);
  await checkExcerpt(db,user,home,input);
  const scope=await transferScope(db,user,home,target);
  // Only fresh work needs an idle destination. A receipt can be replayed
  // while its own Run holds the turn.
  if(await hasQueuedRoomMessage(db,target.space_id,target.conversation_id)
    || await conversationTurnTaken(db,target.space_id,target.conversation_id)) {
    throw new RoomMutationError(409,"Conversation has active or waiting work",{code:"conversation_turn_in_progress"});
  }
  const hash=digest([user,home,session_id,target,history,content,scope.revision]);
  if(!previewId) {
    const preview_id=randomUUID();
    await db.query(`INSERT INTO private_thread_state(session_id,preview_id,preview_digest,expires_at)
      VALUES($1,$2,$3,clock_timestamp()+interval '5 minutes') ON CONFLICT(session_id) DO UPDATE
      SET preview_id=excluded.preview_id,preview_digest=excluded.preview_digest,expires_at=excluded.expires_at`,[session_id,preview_id,hash]);
    return {session_id,target,preview_id,...scope} satisfies AssistantPreview;
  }
  const used=await db.query(`UPDATE private_thread_state SET preview_id=NULL,preview_digest=NULL,expires_at=NULL
    WHERE session_id=$1 AND preview_id=$2 AND preview_digest=$3 AND expires_at>clock_timestamp()`,[session_id,previewId,hash]);
  if(!used.rowCount) throw conflict();
  await new RoomService(config,db).sendMessageInTransaction(db,{userId:user,spaceId:target.space_id},
    target.room_id,target.conversation_id,{content,private_excerpt:true,recipient_segments:[{recipient_agent_ids:[target.agent_id],content}]});
  return {session_id,target,admission:scope.admission};
}
