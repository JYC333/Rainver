import { createHash } from "node:crypto";
import type { ConversationPlanSource } from "@rainver/protocol";
import { installationNote } from "../../hosts/capabilities.js";
import type { ServerConfig } from "../../../config.js";
import type { Queryable } from "../../routeUtils/common.js";
import { linkableProvider, readCliPlanLinksIn } from "./links.js";
import { listApiPlanUsageSourcesIn } from "./service.js";

/** Native copies whose own login has no quota reader, so a manual link is the only source. */
const MANUAL_LINK_HINT_RUNTIMES = new Set(["acp_minimax_code"]);

export type NativeCopy = { agent_id: string; host_id: string; runtime_key: string; installation: string };
type Backend = { agent_id: string; provider_id: string | null; host_id: string | null; runtime_key: string | null; installation: string | null };

/**
 * Each Agent's current backend in this conversation, as its calls are
 * actually made: the newest Run of the Agent here — the Provider recorded when
 * it was dispatched (`runs.model_provider_id`, `recordRemoteRunBackend`), else
 * the one its turn was created for (`conversation_backend.model_provider_id`,
 * the same test the quota gate's `provider_bound` uses), else the native copy
 * of its Host thread. On the built-in Host and on a paired Host alike. An
 * Agent with no Run yet uses its participating conversation binding.
 */
async function conversationBackends(db: Queryable, spaceId: string, sessionId: string): Promise<Backend[]> {
  return (await db.query<Backend>(
    `WITH latest AS (
       SELECT DISTINCT ON (run.agent_id) run.agent_id,
              COALESCE(run.model_provider_id, NULLIF(run.model_override_json->'conversation_backend'->>'model_provider_id', '')) AS provider_id,
              thread.execution_host_id AS host_id, thread.runtime_key, thread.runtime_installation AS installation
         FROM runs run
         LEFT JOIN host_threads thread ON thread.id = run.host_task_thread_id AND thread.space_id = run.space_id
        WHERE run.space_id = $1 AND run.session_id = $2 AND run.agent_id IS NOT NULL
        ORDER BY run.agent_id, run.created_at DESC, run.id DESC
     )
     SELECT agent_id, provider_id, host_id, runtime_key, installation FROM latest
     UNION ALL
     SELECT binding.agent_id, binding.model_provider_id_snapshot, NULL, NULL, NULL
       FROM session_conversation_backends binding
      WHERE binding.space_id = $1 AND binding.session_id = $2 AND binding.participating
        AND binding.backend_mode_snapshot = 'model_provider'
        AND NOT EXISTS (SELECT 1 FROM latest WHERE latest.agent_id = binding.agent_id)`,
    [spaceId, sessionId],
  )).rows;
}

const copyKey = (copy: { host_id: string; runtime_key: string; installation: string }) =>
  `${copy.host_id}\u0000${copy.runtime_key}\u0000${copy.installation}`;
const opaque = (value: string) => `copy:${createHash("sha256").update(value).digest("hex").slice(0, 32)}`;

/**
 * The API plan quota sources of a conversation's Agents, for this viewer only:
 * a Provider-bound Agent counts only when its Provider is one of the viewer's
 * own usable plan connections of a linkable vendor in this Space; a native
 * Agent only through the viewer's own link on the very copy it ran on (the
 * copy's generation check in `links.ts`). Any other Provider — someone
 * else's, another vendor's, disabled, deleted or out of grant — yields
 * nothing: no plan is guessed in its place, and no link is written. Sources
 * are grouped by connection across Agents. Never contacts a vendor or Host.
 * `natives`: the copies Agents are set to run on here, for those with no Run yet.
 */
export async function conversationPlanSources(db: Queryable, config: ServerConfig, spaceId: string, sessionId: string, viewerUserId: string, natives: readonly NativeCopy[] = []): Promise<ConversationPlanSource[]> {
  const recorded = await conversationBackends(db, spaceId, sessionId);
  const known = new Set(recorded.filter(row => row.provider_id || row.host_id).map(row => row.agent_id));
  const backends: Backend[] = [...recorded, ...natives.filter(copy => !known.has(copy.agent_id)).map(copy => ({ ...copy, provider_id: null }))];
  if (!backends.length) return [];
  const providers = await listApiPlanUsageSourcesIn(db, spaceId, viewerUserId);
  const usable = new Map(providers.filter(linkableProvider).map(provider => [provider.provider_id, provider]));
  const links = backends.some(row => !row.provider_id && row.host_id && row.runtime_key && row.installation)
    ? new Map((await readCliPlanLinksIn(db, config, spaceId, viewerUserId, providers)).map(copy => [copyKey(copy), copy]))
    : new Map();
  const sources = new Map<string, ConversationPlanSource>();
  const add = (key: string, base: Omit<ConversationPlanSource, "key" | "agent_ids" | "via">, agentId: string, via?: ConversationPlanSource["via"][number]) => {
    const source = sources.get(key) ?? { key, ...base, agent_ids: [], via: [] };
    if (!source.agent_ids.includes(agentId)) source.agent_ids.push(agentId);
    if (via && !source.via.includes(via)) source.via.push(via);
    sources.set(key, source);
  };
  for (const row of backends) {
    if (row.provider_id) {
      const provider = usable.get(row.provider_id);
      if (provider) add(`provider:${provider.provider_id}`, { state: "available", provider_id: provider.provider_id, label: provider.name, revision: provider.revision }, row.agent_id, "model_provider");
      continue;
    }
    if (!row.host_id || !row.runtime_key || !row.installation) continue;
    const copy = links.get(copyKey({ host_id: row.host_id, runtime_key: row.runtime_key, installation: row.installation }));
    if (!copy) continue; // not a copy the viewer manages, or no longer reported by its Host
    const note = installationNote(copy.installation, copy.account_label);
    const label = `${copy.runtime_name} · ${copy.host_name}${note ? ` (${note})` : ""}`;
    const provider = copy.state === "linked" && copy.provider_id ? usable.get(copy.provider_id) : undefined;
    if (provider) add(`provider:${provider.provider_id}`, { state: "available", provider_id: provider.provider_id, label: provider.name, revision: provider.revision }, row.agent_id, "cli_link");
    else if (copy.state === "unavailable") add(opaque(copyKey(copy)), { state: "unavailable", provider_id: null, label }, row.agent_id);
    else if (copy.state === "unlinked" && MANUAL_LINK_HINT_RUNTIMES.has(copy.runtime_key)) add(opaque(copyKey(copy)), { state: "unlinked", provider_id: null, label }, row.agent_id);
  }
  for (const source of sources.values()) { source.agent_ids.sort(); source.via.sort(); }
  return [...sources.values()].sort((a, b) => a.state.localeCompare(b.state) || a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}
