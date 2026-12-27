import { isManagedInstallation, type ConversationAgentAccounts } from "@rainver/protocol";
import { conversationModel, loadAccountStates, promptCacheTtl } from "../hosts/accountSelection.js";
import { hasSubscriptionQuota } from "../hosts/capabilities.js";
import { canManageHost } from "../hosts/hostCommands.js";
import type { ServerConfig } from "../../config.js";
import { type Queryable } from "../routeUtils/common.js";
import { getRuntimeAdapterSpec } from "../runtimeAdapters/specs.js";
import { chosenInstallation, effectiveAccountChoice, idleSummarySetting, type ConversationAgent } from "../sessions/accountChoice.js";
import { mayContinueLogin } from "../hosts/loginReserveAuthority.js";

interface AgentRuntime {
  agent_id: string;
  host_id: string;
  host_name: string;
  host_owner_user_id: string | null;
  capabilities_json: unknown;
  runtime_key: string;
  profile_installation: string;
  /** Null until the conversation's first message binds the Agent to a thread. */
  thread_id: string | null;
  thread_installation: string | null;
  can_summarize: boolean;
}

/** The CLI each participating Agent runs on here on its own login; before the first message, its default runtime. */
export async function agentRuntimes(db: Queryable, spaceId: string, sessionId: string, agentId: string | null): Promise<AgentRuntime[]> {
  return (await db.query<AgentRuntime>(
    `SELECT member.agent_id, host.id AS host_id, host.name AS host_name, host.owner_user_id AS host_owner_user_id, host.capabilities_json,
            profile.runtime_key, profile.runtime_installation AS profile_installation,
            thread.id AS thread_id, thread.runtime_installation AS thread_installation,
            COALESCE(thread.status = 'active' AND thread.vendor_session_id IS NOT NULL AND thread.dispatch_lock_id IS NULL, false) AS can_summarize
       FROM sessions session
       JOIN room_agent_members member ON member.space_id = session.space_id AND member.room_id = session.room_id AND member.status = 'active'
       LEFT JOIN LATERAL (
         SELECT b.runtime_profile_id, b.participating, b.backend_mode_snapshot FROM session_conversation_backends b
          WHERE b.space_id = session.space_id AND b.session_id = session.id AND b.agent_id = member.agent_id
          ORDER BY b.created_at, b.id LIMIT 1) binding ON true
       JOIN LATERAL (
         SELECT p.runtime_key, p.runtime_installation, p.execution_host_id, p.backend_mode FROM agent_runtime_profiles p
          WHERE p.space_id = session.space_id AND p.agent_id = member.agent_id AND p.enabled
            AND (p.id = binding.runtime_profile_id OR (binding.runtime_profile_id IS NULL AND p.is_default))
          LIMIT 1) profile ON true
       JOIN hosts host ON host.id = profile.execution_host_id AND host.status <> 'revoked'
       LEFT JOIN host_threads thread ON thread.space_id = session.space_id AND thread.session_id = session.id AND thread.agent_id = member.agent_id
        AND thread.container_kind = 'conversation' AND thread.delegation_id IS NULL AND thread.status IN ('active','session_reset')
        AND thread.runtime_key = profile.runtime_key AND thread.execution_host_id = host.id
      WHERE session.space_id = $1 AND session.id = $2 AND ($3::varchar IS NULL OR member.agent_id = $3)
        AND COALESCE(binding.participating, true) AND profile.runtime_installation IS NOT NULL
        AND COALESCE(binding.backend_mode_snapshot, profile.backend_mode) = 'runtime_native'
      ORDER BY member.created_at, member.agent_id`,
    [spaceId, sessionId, agentId],
  )).rows;
}

/** What the account picker of a conversation shows, for the logins this person may spend. Nothing probes a Host. */
export async function conversationAgentAccounts(db: Queryable, spaceId: string, sessionId: string, viewerUserId: string, config?: ServerConfig): Promise<ConversationAgentAccounts[]> {
  const out: ConversationAgentAccounts[] = [];
  for (const runtime of await agentRuntimes(db, spaceId, sessionId, null)) {
    if (!await mayContinueLogin(db, spaceId, viewerUserId, runtime.host_id)) continue;
    const target: ConversationAgent = { spaceId, sessionId, agentId: runtime.agent_id };
    const { choice, source, cli } = await effectiveAccountChoice(db, { ...target, hostId: runtime.host_id, runtimeKey: runtime.runtime_key });
    const installation = chosenInstallation({ runtime_key: runtime.runtime_key, runtime_installation: runtime.profile_installation },
      { runtime_key: runtime.runtime_key, runtime_installation: runtime.thread_installation ?? runtime.profile_installation }, choice)!;
    const accounts = await loadAccountStates(db, { target, hostId: runtime.host_id, runtimeKey: runtime.runtime_key, installation,
      capabilities: runtime.capabilities_json, ...await conversationModel(db, target, runtime.capabilities_json, runtime.runtime_key, installation) });
    const idle = await idleSummarySetting(db, { ...target, hostId: runtime.host_id, runtimeKey: runtime.runtime_key }, runtime.host_owner_user_id);
    const ttl = await promptCacheTtl(db, runtime.runtime_key, runtime.host_id);
    const canManage = config !== undefined && await canManageHost(db, config, runtime.host_id, viewerUserId, { allowBuiltin: true });
    out.push({
      agent_id: runtime.agent_id, host_id: runtime.host_id, host_name: runtime.host_name, runtime_key: runtime.runtime_key,
      runtime_name: getRuntimeAdapterSpec(runtime.runtime_key)?.display_name ?? runtime.runtime_key,
      copy: isManagedInstallation(runtime.profile_installation) ? "managed" : "own",
      choice, source, cli_choice: cli.choice, cli_source: cli.source,
      accounts: accounts.slice(0, 16).map(account => ({
        account: account.ref, installation: account.installation, label: account.label, problem: account.problem,
        in_use: account.installation === installation, windows: account.windows,
        ...(canManage && account.verification_url ? { verification_url: account.verification_url } : {}),
      })),
      idle_summary: idle.setting, idle_summary_source: idle.source,
      idle_summary_available: ttl !== null && ttl >= IDLE_SUMMARY_MIN_TTL_SECONDS && runtime.host_owner_user_id !== null,
      can_refresh: canManage && hasSubscriptionQuota(runtime.runtime_key),
      can_summarize: runtime.can_summarize,
    });
  }
  return out;
}

/** A learned cache lifetime shorter than this leaves no time to write a summary in. */
export const IDLE_SUMMARY_MIN_TTL_SECONDS = 600;
