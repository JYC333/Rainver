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
  if (changed.length !== ids.length) return;
  // Status, wait flags, attempts and completion events cannot change ownership,
  // ACLs, task links or the set of authorized dependencies. Always pass through
  // the canonical Run reader again, including the Session and content gates.
  const update = await repository.facts(userId, undefined, "read_state", { selectedRunIds: ids, includeReads: false });
  const rows = new Map(update.runs.map(run => [run.id, run]));
  if (changed.some(run => rows.get(run.id)?.space_id !== run.space_id)) return;
  return { ...facts, runs: facts.runs.map(run => rows.get(run.id) ?? run) };
}
