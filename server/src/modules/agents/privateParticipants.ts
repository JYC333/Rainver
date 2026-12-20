import { randomUUID } from "node:crypto";
import { participantInstruction, personalAddresses } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { contentReadSql } from "../access/contentAccessSql.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { PgAgentChatRepository } from "./repository.js";
import { normalizeWechatReplyModel, personalAssistantChoices, personalAssistantModel, personalAssistantSession, personalCandidates } from "./personalAssistant.js";

export type Scope = { spaceId: string; userId: string; sessionId: string };
type Member = { id: string; name: string; sessionId: string; profileId: string };
export type Roster = { members: Member[]; chair: string; revision: string; hostId?: string };
export const ASSISTANT = "Assistant";

// The caller holds the account lock and has resolved the owner's personal Session.
export async function readRoster(db: Queryable, scope: Scope): Promise<Roster> {
  const row = (await db.query<{ roster: Roster | null }>(
    `SELECT metadata_json->'private_roster' AS roster FROM sessions WHERE space_id=$1 AND user_id=$2 AND id=$3
       AND metadata_json @> '{"wechat_personal":true}'::jsonb`,
    [scope.spaceId, scope.userId, scope.sessionId])).rows[0];
  if (!row) throw new HttpError(409, "Conversation unavailable");
  if (row.roster?.members.length) return row.roster;
  return { members: [], chair: scope.sessionId, revision: row.roster?.revision ?? "initial" };
}

async function privateHost(db: Queryable, config: ServerConfig, scope: Scope) {
  const target = await personalAssistantChoices(db, config, scope.userId, true);
  // Before the first invitation a settled thread can be replaced by
  // the account's next model choice, just as on an ordinary solo send.
  const model = await personalAssistantModel(db, scope.userId, await personalAssistantSession(db,scope.userId));
  const candidate = target && personalCandidates(target, normalizeWechatReplyModel(model,target.choices));
  if (!candidate) throw new HttpError(409, "Choose an Assistant model first");
  const host = (await db.query<{execution_host_id:string}>("SELECT execution_host_id FROM agent_runtime_profiles WHERE id=$1 FOR SHARE",
    [candidate.choice.id])).rows[0]?.execution_host_id;
  if (!host) throw new HttpError(409, "Assistant Host unavailable");
  return host;
}

// Preview only. editRoster rechecks uniqueness and access under lock.
export async function invitationNames(db: Queryable, spaceId: string, userId: string) {
  const matches = await db.query<{name:string}>(`
    SELECT DISTINCT a.name FROM agents a WHERE a.space_id=$1 AND a.owner_user_id=$2
      AND a.project_id IS NULL AND a.agent_kind='standard' AND a.status='active'
      AND ${contentReadSql("agent", "a", "$2")}`, [spaceId, userId]);
  return matches.rows.map(row => row.name);
}

export async function eligibleParticipant(db: Queryable, scope: Scope, id: string, name: string) {
  const agent = await new PgAgentChatRepository(db).getAgentForChat(scope.spaceId,scope.userId,id);
  if (!agent || agent.name !== name || !(await db.query(
    `SELECT 1 FROM agents WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND project_id IS NULL
       AND agent_kind='standard' AND status='active' AND name=$4 FOR SHARE`,
    [id,scope.spaceId,scope.userId,name])).rowCount) throw new HttpError(409,"Participant unavailable");
}

export async function editRoster(db: Queryable, config: ServerConfig, scope: Scope, roster: Roster, text: string) {
  const command = participantInstruction(text);
  if (!command) throw new HttpError(422,"Use one exact participant instruction");
  const { action, name } = command;
  const member = roster.members.find(m => m.name === name);
  if (action === "join") {
    if (member || name === ASSISTANT || roster.members.length >= 8) throw new HttpError(409,"Choose a new participant");
    const matches = await db.query<{id:string}>(
      `SELECT id FROM agents WHERE space_id=$1 AND owner_user_id=$2 AND project_id IS NULL
         AND agent_kind='standard' AND status='active' AND name=$3 FOR SHARE`, [scope.spaceId,scope.userId,name]);
    if (matches.rows.length !== 1) throw new HttpError(409,"Choose one uniquely named personal Agent");
    const id = matches.rows[0]!.id;
    await eligibleParticipant(db,scope,id,name);
    if (roster.members.some(m => m.id === id)) throw new HttpError(409,"Agent already participating");
    roster.hostId ??= await privateHost(db,config,scope);
    const options = (await new PgConversationBackendRepository(db).listOptions(scope.spaceId,scope.userId,id))
      .filter(o => o.host_id === roster.hostId && o.usable && o.workspace_mode === "managed");
    const defaults = options.filter(o => o.is_default);
    const profile = options.length === 1 ? options[0] : defaults.length === 1 ? defaults[0] : null;
    if (!profile) throw new HttpError(409,"Set one usable default runtime on the same Host");
    // Rejoining gets a new transcript, managed directory and vendor session.
    const child = await new PgSessionRepository(db).createSession(scope.spaceId,scope.userId,
      { title: name, metadata: { private_participant: true } });
    roster.members.push({ id, name, sessionId: child.id, profileId: profile.runtime_profile_id });
  } else if (action === "chair" && name === ASSISTANT) {
    roster.chair = scope.sessionId;
  } else {
    if (!member) throw new HttpError(409,"Choose an existing participant");
    if (action === "chair") {
      await eligibleParticipant(db,scope,member.id,name);
      roster.chair = member.sessionId;
    } else {
      if (member.sessionId === roster.chair) throw new HttpError(409,"Choose another chair first");
      roster.members = roster.members.filter(m => m !== member);
      if (!roster.members.length) delete roster.hostId;
    }
  }
  roster.revision = randomUUID();
  await db.query(`UPDATE sessions SET metadata_json=jsonb_set(metadata_json,'{private_roster}',$4::jsonb)
    WHERE id=$1 AND space_id=$2 AND user_id=$3`,[scope.sessionId,scope.spaceId,scope.userId,JSON.stringify(roster)]);
}

// Only leading names chosen by the person. No model output can initiate a send.
export function recipients(sessionId: string, roster: Roster, text: string, typedEnd?: number) {
  const targets = new Map(roster.members.map(m => [m.name, m.sessionId]));
  targets.set(ASSISTANT, sessionId);
  const { names, hasMessage } = personalAddresses(text, [...targets.keys()], typedEnd);
  if (names.length > 3) throw new HttpError(422, "Address up to three existing participants by exact name");
  if (names.length && !hasMessage) throw new HttpError(422,"Include a message after the names");
  return names.length ? names.map(name => targets.get(name)!) : [roster.chair];
}
