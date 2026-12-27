import { integrationSessionKey } from "../projectFolders/workspaceIntegrationSummary.js";
import type { AgentAttentionRepository } from "./repository.js";

type Revision = [scope: string, slot: number | null, tx: string | null, previous: string | null, run: string | null];
export type AttentionFacts = Awaited<ReturnType<AgentAttentionRepository["facts"]>>;

/** Every changed writer slot must prove one continuous step from the pinned
 * snapshot, on a single Run. No guesses across gaps, membership changes,
 * global invalidations, new sources or transactions touching other inputs. */
function progressIds(before: string, after: string): string[] | null {
  const old: Revision[] = JSON.parse(before);
  const next: Revision[] = JSON.parse(after);
  const scopes = new Set(old.map(([scope]) => scope));
  const prior = new Map(old.filter(([, slot]) => slot !== null).map(([scope, slot, tx]) => [`${scope}/${slot}`, tx]));
  const ids = new Set<string>();
  for (const [scope, slot, tx, previous, run] of next) {
    if (!scopes.has(scope)) return null;
    if (slot === null) continue;
    const key = `${scope}/${slot}`;
    const prev = prior.get(key) ?? null;
    prior.delete(key);
    if (prev === tx) continue;
    if (!scope.startsWith("space:") || !run || previous !== prev) return null;
    ids.add(run);
  }
  if (prior.size || scopes.size !== new Set(next.map(([scope]) => scope)).size) return null;
  return [...ids];
}

export async function refreshProgress(repository: AgentAttentionRepository, userId: string,
  facts: AttentionFacts, before: string, after: string): Promise<AttentionFacts | undefined> {
  const ids = progressIds(before, after);
  if (!ids?.length) return;
  const expected = new Set(ids);
  const changed = facts.runs.filter(run => expected.has(run.id));
  // Status, wait flags, attempts and completion events cannot change ownership,
  // ACLs, task links or the set of authorized dependencies. Always pass through
  // the canonical Run reader again, including the Session and content gates.
  const update = await repository.facts(userId, undefined, "read_state", { selectedRunIds: ids, includeReads: false });
  const rows = new Map(update.runs.map(run => [run.id, run]));
  // A newly visible Run needs its full lineage.
  if (rows.size > changed.length) return;
  if (changed.some(run => rows.get(run.id)?.space_id !== run.space_id)) return;
  const runs = facts.runs.map(run => rows.get(run.id) ?? run);
  // Hidden progress can start or end the only activity in a readable conversation.
  const hidden = changed.length !== expected.size;
  const unreadable = hidden ? await repository.unreadableActiveSessions(userId, null, facts.runs) : facts.unreadable;
  // A merge waits for the Run that checks or continues it in its conversation. That Run's
  // status decides what the merge says, never whether there is one to name.
  const merging = (hidden ? runs : update.runs).filter(run =>
    facts.integrations.has(integrationSessionKey(run.space_id, run.group?.session_id ?? run.session_id ?? "")));
  const integrations = new Map([...facts.integrations, ...await repository.integrations(userId, merging)]);
  return { ...facts, runs, unreadable, integrations };
}
