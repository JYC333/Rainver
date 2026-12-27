import type { OperationActor } from "@rainver/protocol";
import { personAloneConversation, type ConversationRun } from "../access/personAloneConversation.js";
import { sharedProjectConversation } from "../access/sharedProjectConversation.js";
import { recordAgentDataRead } from "../contentAccess/agentReads.js";
import type { AgentTurns, FileTurn } from "../files/index.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { hasSensitivePluginRead, holdsRestrictedOrdinarySource, readRunContextTaint } from "../runs/contextTaint.js";
import { currentRuntimeContextInputRef } from "../runs/orchestrationService.js";
import type { RunRecord } from "../runs/repository.js";
import { loadAuthorizedCurrentContextMessage } from "../runtimeContext/productionAcquisition.js";
import { addressOfReadableItem } from "../sources/itemAddress.js";
import { libraryLinkReader, messageHasLink, messageHasText } from "../sources/libraryLinks/turn.js";
import { assertDirectInstructionActor } from "../systemActions/operations/actor.js";
import { hidden, OperationError, OperationReleaseRefusal, OperationUnkeptRefusal } from "../systemActions/operations/errors.js";
import { recordModelContextSources } from "./personalModelSources.js";
import { egressSettingsFence, sourceVerdict } from "./sourceSpaceEgress.js";

/*
 * Whose turn an Agent's file action answers, decided from the stored Run
 * alone, as `library.link.save` decides it. The rules of the files themselves
 * are in `files/agents.ts`.
 */

const refuse = (code: string, message: string) => new HttpError(409, message, { code });
/** Never kept: with the setting on again the same call goes through. */
const modelWithheld = (what = "nothing was named or changed") => new OperationUnkeptRefusal(409, "files",
  `This Space's settings do not let its content reach the Agent's model, so ${what}. Do not retry; tell the person they can do it in the app.`, "file_model_withheld");

/** Asks for the Space's setting. Somebody who is no member any more is not told that there is one. */
async function assertModelMayRead(db: Queryable, person: string, space: string, lock: boolean, what?: string): Promise<void> {
  const { verdict } = await sourceVerdict(db, person, space, space, lock);
  if (verdict === "not_space_member") throw hidden();
  if (verdict) throw modelWithheld(what);
}

/** The Run of an Agent that answers a person's own direct instruction. Anything else is not found. */
async function instructedRun(db: Queryable, actor: OperationActor): Promise<{ run: RunRecord; person: string }> {
  if (actor.principal.kind !== "agent" || !actor.run_id || !actor.on_behalf_of_user_id) throw hidden();
  await assertDirectInstructionActor(db, actor);
  const run = (await db.query<RunRecord>("SELECT * FROM runs WHERE id=$1 AND space_id=$2", [actor.run_id, actor.space_id])).rows[0];
  if (!run) throw hidden();
  return { run, person: actor.on_behalf_of_user_id };
}

/** The person's own Reading in their personal Assistant, or the Project whose conversation this is. */
async function placeOf(db: Queryable, run: RunRecord, person: string): Promise<Omit<FileTurn, "actor"> | null> {
  if (!run.session_id) return null;
  if (await libraryLinkReader(db, run) === person) return { projectId: null, alone: true };
  const conversation: ConversationRun = {
    id: run.id, space_id: run.space_id, project_id: run.project_id, visibility: run.visibility ?? "", owner_user_id: run.owner_user_id ?? null, session_id: run.session_id,
  };
  const own = await personAloneConversation(db, conversation, person);
  const projectId = own ? own.projectId : (await sharedProjectConversation(db, conversation, person))?.projectId ?? null;
  if (!projectId) return null;
  // An Agent that is kept to one Project acts in no other.
  const kept = (await db.query<{ access_project_id: string | null }>(
    "SELECT access_project_id FROM agents WHERE id=$1 AND space_id=$2", [run.agent_id, run.space_id])).rows[0]?.access_project_id;
  return kept && kept !== projectId ? null : { projectId, alone: !!own };
}

export const agentFileTurns: AgentTurns = {
  async admit(db, actor) {
    const { run, person } = await instructedRun(db, actor), spaceId = actor.space_id;
    const place = await placeOf(db, run, person);
    if (!place) {
      throw refuse("file_conversation", "Files are reached only in a conversation of their Project, or, for the person's own Reading, in their personal Assistant conversation.");
    }
    await assertModelMayRead(db, person, spaceId, false);
    return { ...place, actor: { spaceId, userId: person } };
  },

  async assertCleanContext(db, actor, hold) {
    const taint = await readRunContextTaint(db, actor.space_id, actor.run_id!, { forShare: hold });
    if (!hasSensitivePluginRead(taint) && !holdsRestrictedOrdinarySource(taint, actor.on_behalf_of_user_id)) return;
    // Never kept, so that the reason stands for what the Run has read and not for the call.
    throw new OperationUnkeptRefusal(409, "files",
      "This conversation has read sensitive or other people's restricted material, so writing for the person is refused here. Ask the person to do it in the app or in a new conversation.", "file_restricted_context");
  },

  async wrote(db, actor, what) {
    const { run, person } = await instructedRun(db, actor), current = currentRuntimeContextInputRef(run);
    if (current?.type !== "message" || !run.session_id) return false;
    const message = await loadAuthorizedCurrentContextMessage(db, {
      spaceId: actor.space_id, userId: person, sessionId: run.session_id, runId: run.id, messageId: current.id,
    });
    if (message?.role !== "user") return false;
    return "link" in what ? messageHasLink(message.content, what.link) : messageHasText(message.content, what.text);
  },

  addressReaders: (db, { actor, projectId }, address) => addressOfReadableItem(db, actor, projectId, address),

  async confirm(tx, actor) {
    // Writers of the setting hold this lock alone, some of them before a Project and some after one that a file command holds
    // for itself. Waiting for it here could therefore close a circle, so a taken lock is answered at once.
    const { rows: [fence] } = await tx.query<{ held: boolean }>("SELECT pg_try_advisory_xact_lock_shared(hashtext($1)) AS held", [egressSettingsFence(actor.space_id)]);
    if (!fence?.held) {
      throw new OperationUnkeptRefusal(503, "files", "The Space's settings are being changed right now, so nothing was changed. Try once more.", "file_setting_changing");
    }
    await assertModelMayRead(tx, actor.on_behalf_of_user_id!, actor.space_id, false);
  },

  async release(audit, actor, operation, fileIds, what) {
    const { run, person } = await instructedRun(audit, actor), space = actor.space_id;
    try {
      await assertModelMayRead(audit, person, space, true, what);
    } catch (error) {
      throw error instanceof OperationError ? new OperationReleaseRefusal(error) : error;
    }
    if (!fileIds.length) return;
    // What the personal Assistant was given leaves its retained conversation once the Space withholds it.
    const personal = await libraryLinkReader(audit, run) === person;
    if (personal) await recordModelContextSources(audit, { sessionId: run.session_id!, runId: run.id }, [space]);
    await recordAgentDataRead(audit, {
      spaceId: space, ownerUserId: person, runId: run.id, agentId: run.agent_id, actionId: operation, resourceType: "file", resourceIds: fileIds,
      dataClass: personal ? "personal" : "non_sensitive", grantId: null,
    });
  },
};
