import { participantInstruction, type OperationActor, type ConversationExecutionInitializeRequest } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { hidden } from "../systemActions/operations/errors.js";

// In addition to assertDirectInstructionActor, bind the exact delta to the
// original person's entire trigger message. Never consult model-supplied text.
export async function assertParticipantInstruction(db: Queryable, actor: OperationActor,
  input: ConversationExecutionInitializeRequest & { session_id: string }) {
  if (input.chair_agent_id || input.participant_agent_ids) throw hidden();
  if (!input.participant_changes) return;
  const [change] = input.participant_changes;
  if (!change || input.participant_changes.length !== 1 || !input.participants_revision || input.workspace_baseline) throw hidden();
  const row = (await db.query<{ content: string; room_id: string }>(
    `SELECT m.content,g.room_id FROM runs r
       JOIN agent_run_groups g ON g.id=r.run_group_id AND g.space_id=r.space_id AND g.session_id=r.session_id
       JOIN messages m ON m.id=g.trigger_message_id AND m.space_id=g.space_id AND m.session_id=g.session_id
       JOIN room_message_text_origins o ON o.message_id=m.id AND o.session_id=m.session_id
         AND o.space_id=m.space_id AND o.author_user_id=m.user_id AND o.origin='typed'
         AND o.content_sha256=encode(sha256(convert_to(m.content,'UTF8')),'hex')
      WHERE r.id=$1 AND r.space_id=$2 AND r.session_id=$3 AND m.user_id=$4
        AND m.role='user' AND m.sender_agent_id IS NULL AND g.root_run_id=r.id`,
    [actor.run_id, actor.space_id, input.session_id, actor.on_behalf_of_user_id],
  )).rows[0];
  const command = row && participantInstruction(row.content);
  if (!command || command.action !== (change.participating ? "join" : "remove")) throw hidden();
  const matches = await db.query<{ agent_id: string }>(
    `SELECT m.agent_id FROM room_agent_members m JOIN agents a ON a.id=m.agent_id AND a.space_id=m.space_id
      WHERE m.space_id=$1 AND m.room_id=$2 AND m.status='active' AND a.name=$3 FOR SHARE OF m,a`,
    [actor.space_id, row.room_id, command.name]);
  if (matches.rows.length !== 1 || matches.rows[0]?.agent_id !== change.agent_id) throw hidden();
  for (const runtime of [input.runtime, ...input.additional_runtimes ?? []]) {
    if (change.participating && runtime.agent_id === change.agent_id) continue;
    if (!(await db.query(`SELECT 1 FROM session_conversation_backends WHERE space_id=$1 AND session_id=$2
      AND agent_id=$3 AND runtime_profile_id=$4 AND participating`,
      [actor.space_id, input.session_id, runtime.agent_id, runtime.runtime_profile_id])).rowCount) throw hidden();
  }
}
