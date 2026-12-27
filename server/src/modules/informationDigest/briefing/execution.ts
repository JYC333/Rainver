import { briefReachesExecutionWith } from "./briefEgressRead.js";
import type {RuntimeSessionConfigSelection} from '@rainver/protocol';
import {validateSessionConfig} from '../../sessions/sessionConfig.js';
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { PgConversationBackendRepository } from "../../sessions/conversationBackendRepository.js";
import { lineageRelease } from "../../retrieval/lineageRelease.js";
import type { RetrievalEgressDestination } from "../../retrieval/egress/egressPolicy.js";

export interface BriefingExecution { agent_id: string; runtime_profile_id: string; session_config?:RuntimeSessionConfigSelection[] }

/**
 * What a Source's model-egress consent is checked against: an execution still
 * to be chosen (resolved from its runtime Profile now), or a model call whose
 * destination is already fixed — a Run's Delivery (`runtimeContext/runDestination.ts`).
 */
export type BriefingEgress = BriefingExecution | { destination: RetrievalEgressDestination };

/**
 * The model a briefing runs on: the requester's own active Agent and an
 * enabled runtime profile usable by them now — the same rule material
 * processing uses. No system Agent's authority is borrowed.
 */
export async function selectExecution(db: Queryable, spaceId: string, userId: string, requested: Partial<BriefingExecution>, lock = false): Promise<BriefingExecution> {
  const selected = (await db.query<BriefingExecution>(
    `SELECT a.id AS agent_id, p.id AS runtime_profile_id
       FROM agents a JOIN agent_runtime_profiles p ON p.agent_id = a.id AND p.space_id = a.space_id
      WHERE a.space_id = $1 AND a.owner_user_id = $2 AND a.status = 'active' AND a.agent_kind <> 'system_assistant'
        AND p.enabled = true AND ($3::varchar IS NULL OR a.id = $3) AND ($4::varchar IS NULL OR p.id = $4)
      ORDER BY p.is_default DESC, a.created_at, p.id LIMIT 1${lock ? " FOR SHARE OF a,p" : ""}`,
    [spaceId, userId, requested.agent_id ?? null, requested.runtime_profile_id ?? null],
  )).rows[0];
  if (!selected) throw new HttpError(409, "Choose one of your Agents with an enabled runtime to generate briefings", { code: "briefing_execution_setup_required" });
  const option = (await new PgConversationBackendRepository(db).listOptions(spaceId, userId, selected.agent_id))
    .find((candidate) => candidate.runtime_profile_id === selected.runtime_profile_id);
  if (!option || option.usable === false) throw new HttpError(409, "The selected Agent runtime is not usable now", { code: "briefing_execution_setup_required" });
  return {...selected,...(requested.session_config?{session_config:validateSessionConfig(requested.session_config,option.session_config_options??[])}:{})};
}

export { sourceEgressAllowed } from "./sourceEgressRead.js";
export const briefReachesExecution = briefReachesExecutionWith.bind(null, lineageRelease);
