import type { Queryable } from "../routeUtils/common.js";
import { renderDataPack, systemDataPack } from "../dataPacks/catalog.js";
import { pendingBriefingReferences } from "../informationDigest/briefing/referenceDelivery.js";
import { RoomMutationError } from "../rooms/roomMutationError.js";
import { loadAuthorizedCurrentContextMessage } from "../runtimeContext/productionAcquisition.js";
import { declaredRoleSystemResources } from "../runtimeContext/roleSystemResources.js";
import { loadConversationLinkBlocks, loadConversationMessageContext } from "../sessions/conversationInputService.js";
import { estimateModelTokens } from "../usage/modelCatalog.js";

/**
 * Kept for what every launch adds in bounded form: section headings, the Room identity block, the instruction of each
 * accepted Skill (at most eight; their files are links), Run control and the optional Note excerpt.
 */
const LAUNCH_FRAMING_RESERVE_TOKENS = 8_192;

/** Per referenced file: the Host may link its copy in a worktree of its own, whose root is not the registered one. */
const HOST_ROOT_RESERVE_TOKENS = 128;

interface ReplacementInputs {
  /** The person's message as the launch renders it: its text, attachment descriptors and links, and quoted history. */
  message: number;
  /** Everything else a fresh session is sent beside the Run's prompt. */
  standing: number;
}

/**
 * What the launch of a replacement session delivers beside its Run's prompt (`runtimeContext/productionAcquisition.ts`),
 * in estimated tokens. Measured before the source session is left: the message through the authorized rendering its
 * Delivery uses, Project and Agent text from its stored length alone, at one token a character. Nothing is released,
 * recorded or locked here. Null when it cannot be bounded: the message is not readable for this turn, it carries images
 * (their cost depends on the target model, not on any text), or the Setup pins references resolved only at launch.
 */
export async function replacementInputs(db: Queryable, input: {
  spaceId: string; sessionId: string; userId: string; agentId: string; projectId: string | null;
  /** The message that is this turn's current input; null for a delegation, whose prompt is its whole request. */
  messageId: string | null;
  runId?: string; agentVersionId?: string | null;
}): Promise<ReplacementInputs | null> {
  let message = 0;
  let briefings = 0;
  if (input.messageId) {
    const messageId = input.messageId;
    let current: Awaited<ReturnType<typeof loadAuthorizedCurrentContextMessage>>;
    try {
      current = await loadAuthorizedCurrentContextMessage(db, {
        messageId, spaceId: input.spaceId, sessionId: input.sessionId, userId: input.userId, runId: input.runId ?? "", lock: false,
      });
    } catch (error) {
      if (error instanceof RoomMutationError) return null;
      throw error;
    }
    if (!current) return null;
    if ((await db.query("SELECT 1 FROM message_input_parts WHERE space_id = $1 AND message_id = $2 AND kind = 'image' LIMIT 1",
      [input.spaceId, messageId])).rows.length) return null;
    const rendered = await loadConversationMessageContext(db, { spaceId: input.spaceId, messageId, content: current.content });
    // A manual retry attaches file snapshots instead of links, and never replaces its session: no caller measures one.
    const links = await loadConversationLinkBlocks(db, { spaceId: input.spaceId, messageId });
    message = estimateModelTokens([rendered.text, current.reference].filter(Boolean).join("\n\n"))
      + links.blocks.reduce((sum, block) => sum + estimateModelTokens(JSON.stringify(block)), 0)
      + links.fileReferences * HOST_ROOT_RESERVE_TOKENS;
    briefings = (await pendingBriefingReferences(db, {
      spaceId: input.spaceId, sessionId: input.sessionId, currentMessageId: messageId, agentId: input.agentId,
    })).reduce((sum, reference) => sum + estimateModelTokens(reference.content), 0);
  }
  const standing = (await db.query<{ characters: string; pinned: number; context_policy_json: unknown; source_role_id: string | null }>(
    `SELECT (COALESCE(length(version.system_prompt), 0)
             + COALESCE((SELECT max(length(instruction.instruction_text)) FROM project_instruction_versions instruction
                 WHERE instruction.id IN (project.active_instruction_version_id, setup.project_instruction_version_id)), 0)
             + COALESCE((SELECT max(length(to_jsonb(brief)::text)) FROM project_brief_versions brief
                 WHERE brief.id IN (project.active_brief_version_id, setup.project_brief_version_id)), 0)) AS characters,
            COALESCE(jsonb_array_length(setup.pinned_refs_json), 0) AS pinned,
            version.context_policy_json, agent.source_role_id
       FROM agents agent
       LEFT JOIN agent_versions version ON version.space_id = agent.space_id AND version.agent_id = agent.id
        AND version.id = COALESCE($6, agent.current_version_id)
       LEFT JOIN projects project ON project.id = $4 AND project.space_id = agent.space_id
       LEFT JOIN LATERAL (
         SELECT stored.pinned_refs_json, stored.project_brief_version_id, stored.project_instruction_version_id
           FROM work_context_setups stored
           JOIN room_conversation_recipients scope ON scope.id = stored.work_context_scope_id AND scope.space_id = stored.space_id
           JOIN room_agent_members member ON member.id = scope.room_agent_member_id AND member.space_id = scope.space_id
          WHERE stored.space_id = agent.space_id AND stored.user_id = $5 AND scope.session_id = $3 AND member.agent_id = agent.id
          ORDER BY stored.version DESC LIMIT 1
       ) setup ON true
      WHERE agent.space_id = $1 AND agent.id = $2`,
    [input.spaceId, input.agentId, input.sessionId, input.projectId, input.userId, input.agentVersionId ?? null],
  )).rows[0];
  if (!standing || standing.pinned > 0) return null;
  const packs = declaredRoleSystemResources(standing.context_policy_json).data_packs
    .flatMap(id => systemDataPack(id, standing.source_role_id) ?? [])
    .reduce((sum, pack) => sum + estimateModelTokens(renderDataPack(pack)), 0);
  return { message, standing: LAUNCH_FRAMING_RESERVE_TOKENS + briefings + Number(standing.characters) + packs };
}
