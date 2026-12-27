import {
  CALENDAR_OPERATION_SCHEMAS, type OperationActor, type OperationInput,
  type RegisteredSystemActionDefinition,
} from "@rainver/protocol";
import { contentReadSql } from "../access/contentAccessSql.js";
import { lockProjectAudience } from "../projects/access.js";
import { lockRoomExecutionAuthority } from "../rooms/agentUsageSql.js";
import { conversationAgentParticipatesSql, roomAgentUseSql } from "../access/roomExecutionAccess.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { holdsRestrictedOrdinarySource, readRunContextTaint } from "../runs/contextTaint.js";
import { currentRuntimeContextInputRef } from "../runs/orchestrationService.js";
import type { RunRecord } from "../runs/repository.js";
import { loadAuthorizedCurrentContextMessage } from "../runtimeContext/productionAcquisition.js";
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import { PgConversationRuntimeSessionRepository } from "../sessions/conversationRuntimeSessionRepository.js";
import { assertDirectInstructionActor } from "../systemActions/operations/actor.js";
import { SpaceCommandError } from "../spaces/roleLock.js";
import { hidden, markedRefusal } from "../systemActions/operations/errors.js";
import type { OperationRegistration, ResolvedOperation } from "../systemActions/operations/types.js";
import { CalendarService } from "./service.js";

type CalendarOperation = keyof typeof CALENDAR_OPERATION_SCHEMAS;

interface CalendarPlacement {
  session_id: string;
  room_id: string | null;
  room_project_id: string | null;
  session_project_id: string | null;
  agent_project_id: string | null;
  agent_access_project_id: string | null;
}

interface CalendarAuthority extends ResolvedOperation {
  placement: CalendarPlacement | null;
}

async function calendarPlacement(db: Queryable, actor: OperationActor): Promise<CalendarPlacement | null> {
  return (await db.query<CalendarPlacement>(
    `SELECT s.id AS session_id, s.room_id, room.project_id AS room_project_id,
            s.project_id AS session_project_id, a.project_id AS agent_project_id,
            a.access_project_id AS agent_access_project_id
       FROM runs r
       JOIN sessions s ON s.space_id=r.space_id AND s.id=r.session_id
       JOIN agents a ON a.space_id=r.space_id AND a.id=r.agent_id
       LEFT JOIN rooms room ON room.space_id=s.space_id AND room.id=s.room_id
      WHERE r.space_id=$1 AND r.id=$2 AND r.agent_id=$3`,
    [actor.space_id, actor.run_id, actor.agent_id],
  )).rows[0] ?? null;
}

async function lockCalendarPlacement(db: Queryable, actor: OperationActor, placement: CalendarPlacement) {
  const { space_id: space } = actor;
  // Match conversation admission: Project audiences, Room, conversation,
  // then the operation core pins the person, Agent and Run.
  if (placement.room_id) {
    // A Room-only grant rests on the Room's own Project audience, including
    // when the Agent retains a different access Project.
    await lockRoomExecutionAuthority(db, space, placement.room_project_id, placement.room_id);
  } else {
    const projects = [placement.session_project_id, placement.agent_project_id, placement.agent_access_project_id];
    for (const project of [...new Set(projects)].sort()) {
      if (project) await lockProjectAudience(db, space, project);
    }
  }
  await new PgConversationRuntimeSessionRepository(db).lockConversation(space, placement.session_id);
  await db.query("SELECT id FROM sessions WHERE space_id=$1 AND id=$2 FOR SHARE", [space, placement.session_id]);
}

function person(actor: OperationActor, operation: CalendarOperation) {
  const userId = actor.on_behalf_of_user_id;
  if (!userId || (actor.principal.kind === "user"
    ? actor.principal.id !== userId
    : actor.principal.kind !== "agent" || operation !== "calendar.event.create")) throw hidden();
  return { spaceId: actor.space_id, userId };
}

async function assertCalendarConversation(db: Queryable, actor: OperationActor, placement: CalendarPlacement | null) {
  await assertDirectInstructionActor(db, actor);
  const identity = person(actor, "calendar.event.create");
  const currentPlacement = await calendarPlacement(db, actor);
  if (!placement || !currentPlacement ||
    (Object.keys(placement) as (keyof CalendarPlacement)[]).some(key => placement[key] !== currentPlacement[key])) throw hidden();
  const run = (await db.query<RunRecord>(
    "SELECT * FROM runs WHERE id = $1 AND space_id = $2", [actor.run_id, identity.spaceId],
  )).rows[0];
  if (!run?.session_id || !await new PgConversationExecutionContextRepository(db)
    .getVisibleSession(identity, run.session_id)) throw hidden();
  const admitted = await db.query(
    `SELECT 1 FROM agents a
       JOIN sessions s ON s.space_id=a.space_id AND s.id=$3
      WHERE a.space_id=$1 AND a.id=$2
        AND ((s.room_id IS NULL AND (s.agent_id IS NULL OR s.agent_id=a.id)
              AND ${contentReadSql("agent", "a", "$4", { includeOversight: false })})
          OR (s.room_id IS NOT NULL AND ${roomAgentUseSql("a", "$4", "s.room_id")}
              AND ${conversationAgentParticipatesSql("s.space_id", "s.id", "a.id")}))`,
    [identity.spaceId, actor.agent_id, run.session_id, identity.userId],
  );
  if (!admitted.rowCount) throw hidden();
  const current = currentRuntimeContextInputRef(run);
  if (current?.type !== "message") throw hidden();
  const message = await loadAuthorizedCurrentContextMessage(db, {
    ...identity, sessionId: run.session_id, runId: run.id, messageId: current.id,
  });
  if (message?.role !== "user") throw hidden();
  return run.id;
}

export function calendarRegistrations(definitions: ReadonlyMap<string, RegisteredSystemActionDefinition>): OperationRegistration[] {
  return (Object.keys(CALENDAR_OPERATION_SCHEMAS) as CalendarOperation[]).map(id => ({
    definition: definitions.get(id)!,
    successStatus: id === "calendar.event.create" ? 201 : 200,
    ...(id === "calendar.event.create" ? {} : { domainAuthorizationFirst: true as const }),
    async resolve(db, raw, actor): Promise<CalendarAuthority> {
      const eventId = (raw as Partial<OperationInput<"calendar.event.delete">>).event_id ?? null;
      const agent = actor.principal.kind === "agent";
      return {
        authority: agent ? `space:${actor.space_id}:run:${actor.run_id}` : `space:${actor.space_id}`,
        targets: { space_id: actor.space_id, ...(eventId && { event_id: eventId }) },
        placement: agent ? await calendarPlacement(db, actor) : null,
        resourceType: "space",
        resourceId: actor.space_id,
      };
    },
    async lockBeforeActor(db, _raw, actor, scope) {
      const { placement } = scope as CalendarAuthority;
      if (placement) await lockCalendarPlacement(db, actor, placement);
    },
    async authorize(db, raw, actor, resolved) {
      const eventId = (raw as Partial<OperationInput<"calendar.event.delete">>).event_id;
      const scope = (raw as Partial<OperationInput<"calendar.event.create">>).calendar_scope;
      if (actor.principal.kind === "agent") {
        if (!scope) throw hidden();
        const { placement } = resolved as CalendarAuthority;
        const runId = await assertCalendarConversation(db, actor, placement);
        // Core calls authorize before both execution and replay while the Run is pinned.
        if (scope === "household") {
          const taint = await readRunContextTaint(db, actor.space_id, runId, { forShare: true });
          if (holdsRestrictedOrdinarySource(taint, actor.on_behalf_of_user_id ?? null)) throw hidden();
        }
      }
      await new CalendarService(db).authorizeWrite(person(actor, id), eventId, scope);
    },
    async authorizeResult(db, raw, actor) {
      const result = raw as { space_id: string };
      if (result.space_id !== actor.space_id) throw hidden();
      await new CalendarService(db).authorizeWrite(person(actor, id));
    },
    classifyError(error) {
      if (error instanceof HttpError || error instanceof SpaceCommandError) {
        if (error.statusCode === 404) return hidden();
        return markedRefusal(error, "calendar");
      }
      return undefined;
    },
    async execute(db, raw, actor) {
      const service = new CalendarService(db);
      const identity = person(actor, id);
      switch (id) {
        case "calendar.event.create": return service.create(identity, raw as OperationInput<typeof id>);
        case "calendar.event.update": return service.update(identity, raw as OperationInput<typeof id>);
        case "calendar.event.delete": return service.delete(identity, raw as OperationInput<typeof id>);
      }
    },
  }));
}
