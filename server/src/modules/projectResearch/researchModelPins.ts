import { createHash } from "node:crypto";
import { ResearchCallSchema, type ResearchCall } from "@rainver/protocol";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import type { ReadPointer } from "../systemActions/personReadEntry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { grantGenerationSql, itemGenerationSql, ownContentGenerationSql } from "../agents/directContentRoots.js";
import { researchArtifactOriginSql } from "./researchArtifactAccess.js";
import { researchArtifactDependencyIds } from "./researchArtifactClosure.js";
import { researchReportSources, researchReportSourcesHeld } from "./researchReportSources.js";

/**
 * What the unsupervised Research gate of one output (`assertResearchArtifactReadable` without oversight, through
 * `artifactReadLevel`) actually reads beside the output's own row: every research call that produced it or an Artifact
 * it depends on through `input_refs` (`researchArtifactDependencyIds`), and of each call its Thread and requesting Run
 * (`researchMetadataReadableSql`), its Source items (`progress_json.source_item_ids`, each read in full as the person
 * alone) and channels (each one's connection), and its input Notes, Threads, Tasks and Artifacts (`referenceReadableSql`)
 * — an input Artifact with no Project through the Tasks of the call's Project it is linked to (`owners`: the gate passes
 * while the person reads one of them in full; only those are what it rests on, never another link of the Artifact).
 */
interface ResearchGateReads {
  calls: Array<{ id: string; project_id: string; call: ResearchCall; items: string[]; channels: string[] }>;
  objects: string[]; runs: string[]; tasks: string[]; artifacts: string[]; items: string[]; channels: string[];
  owners: Array<{ artifact: string; task: string; link: string }>;
}

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
const NO_OVERSIGHT = { includeOversight: false };

/** The Research outputs among these Artifacts: those a research call produced (`researchArtifactOriginSql`). */
async function researchOutputs(db: Queryable, spaceId: string, ids: readonly string[]): Promise<string[]> {
  const wanted = sorted(ids.filter(id => typeof id === "string" && id));
  if (!wanted.length) return [];
  return (await db.query<{ id: string }>(
    `SELECT DISTINCT a.id FROM artifacts a JOIN project_operations op ON op.research_call_json IS NOT NULL AND ${researchArtifactOriginSql("a", "op")}
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) ORDER BY a.id`, [spaceId, wanted])).rows.map(row => row.id);
}

/**
 * {@link ResearchGateReads} of one Research output, as `userId` reads now (the Tasks owning a Project-less input), or
 * null when a producing call's binding is malformed or the dependencies pass their bound (the gate refuses the output).
 */
async function researchGateReads(db: Queryable, spaceId: string, userId: string, root: string): Promise<ResearchGateReads | null> {
  const ids = await researchArtifactDependencyIds(db, spaceId, [root]);
  if (ids.length > 200) return null;
  const rows = (await db.query<{ id: string; project_id: string; research_call_json: unknown; progress_json: Record<string, unknown> | null }>(
    `SELECT DISTINCT ON (op.id) op.id, op.project_id, op.research_call_json, op.progress_json FROM artifacts a
       JOIN project_operations op ON op.research_call_json IS NOT NULL AND ${researchArtifactOriginSql("a", "op")}
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) ORDER BY op.id`, [spaceId, ids])).rows;
  const calls: ResearchGateReads["calls"] = [];
  for (const row of rows) {
    const parsed = ResearchCallSchema.safeParse(row.research_call_json);
    if (!parsed.success) return null;
    const progress = row.progress_json ?? {};
    calls.push({
      id: row.id, project_id: row.project_id, call: parsed.data, items: sorted(strings(progress.source_item_ids)),
      channels: sorted([...strings(parsed.data.scope.source_channel_ids), ...strings(progress.channel_ids)]),
    });
  }
  const refs = (...types: string[]) => calls.flatMap(({ call }) => call.input_refs.filter(ref => types.includes(ref.type)).map(ref => ref.id));
  // An input Artifact with no Project passes through a live Task of its call's Project the person reads in full.
  const inputs = calls.flatMap(({ project_id, call }) => call.input_refs.filter(ref => ref.type === "artifact").map(ref => ({ artifact: ref.id, project: project_id })));
  const owners = inputs.length ? (await db.query<{ artifact: string; task: string; link: string }>(
    `SELECT DISTINCT ta.artifact_id AS artifact, t.id AS task, ta.id AS link
       FROM unnest($2::varchar[], $4::varchar[]) AS wanted(artifact_id, project_id)
       JOIN artifacts a ON a.space_id=$1 AND a.id=wanted.artifact_id AND a.project_id IS NULL
       JOIN task_artifacts ta ON ta.space_id=a.space_id AND ta.artifact_id=a.id
       JOIN tasks t ON t.space_id=ta.space_id AND t.id=ta.task_id AND t.project_id=wanted.project_id AND t.deleted_at IS NULL
      WHERE ${contentReadSql("task", "t", "$3", NO_OVERSIGHT)}
        AND ${contentAccessLevelSql({ definition: contentResourceDefinition("task")!, alias: "t", userExpr: "$3", ...NO_OVERSIGHT })}='full'
      ORDER BY 1, 2, 3`,
    [spaceId, inputs.map(entry => entry.artifact), userId, inputs.map(entry => entry.project)])).rows : [];
  return {
    calls,
    objects: sorted([...calls.map(({ call }) => call.thread_id), ...refs("note", "inquiry_thread")]),
    runs: sorted(calls.flatMap(({ call }) => call.requested_by_run_id ? [call.requested_by_run_id] : [])),
    tasks: sorted(refs("task")),
    artifacts: sorted(ids.filter(id => id !== root)),
    items: sorted(calls.flatMap(call => call.items)),
    channels: sorted(calls.flatMap(call => call.channels)),
    owners,
  };
}

/**
 * What a Research output given to the personal Assistant's model rests on beyond its own Artifact, named beside it in
 * the egress ledger and the members' notice (`input`): every producing call's Thread and requesting Run, its input
 * Notes, Threads and Tasks, the Task through which the person reads each Project-less input Artifact, and every
 * dependency Artifact — exactly what the unsupervised Research gate reads (`ResearchGateReads`), never another
 * `task_artifacts` link of the output or of an input. Each pin gives none of its content, carries no Source lineage of
 * its own (the output's lineage walks the call's inputs, `researchInputLineageRefs`) and is no read gate of its own:
 * the output's detail gate judges them all as the person alone, and the output's own generation names the generation
 * of each (`researchInputGenerations`), so one revoked and granted again stops a continued context.
 *
 * By Artifact id: absent for an Artifact no research call produced; null when the output's gate cannot be read (a
 * producing call's binding is malformed or its dependency closure passes its bound: the gate refuses it).
 */
export async function researchArtifactInputPins(
  db: Queryable, identity: SpaceUserIdentity, artifactIds: readonly string[],
): Promise<Map<string, ReadPointer[] | null>> {
  const out = new Map<string, ReadPointer[] | null>();
  for (const root of await researchOutputs(db, identity.spaceId, artifactIds)) {
    const reads = await researchGateReads(db, identity.spaceId, identity.userId, root);
    if (!reads) { out.set(root, null); continue; }
    const named = (resource_type: string) => (id: string): ReadPointer => ({ resource_type, id, carriesContent: false, contentRead: false, input: true });
    out.set(root, [
      ...reads.objects.map(named("space_object")),
      ...reads.runs.map(named("run")),
      ...reads.artifacts.map(named("artifact")),
      ...sorted([...reads.tasks, ...reads.owners.map(owner => owner.task)]).map(named("task")),
    ]);
  }
  return out;
}

/** The pins of several Research outputs given together (`researchArtifactInputPins`), or null when one cannot be named. */
export function researchPinsOf(pins: ReadonlyMap<string, ReadPointer[] | null>, artifactIds: readonly string[]): ReadPointer[] | null {
  const out: ReadPointer[] = [];
  for (const id of artifactIds) {
    const found = pins.get(id);
    if (found === null) return null;
    if (found) out.push(...found);
  }
  return out;
}

/**
 * The generation, as `userId` holds it now, of everything the unsupervised Research gate of each Research output among
 * these Artifacts reads (`ResearchGateReads`), by Artifact id (absent for any other Artifact): each producing call's
 * binding and Source item and channel lists; each Thread, input Note and Thread with its Project shares, requesting Run,
 * input Task and dependency Artifact at its `access_revision` and the reader's grant on it; each Source item at the
 * generation its own read pins (`itemGenerationSql`: its revision, the reader's grant and admission through its
 * connection); each channel's connection at its revision and the reader's grant; and each Task through which a
 * Project-less input is read, as `owners` names it. The output's own read gate pins this beside its own generation
 * (`artifactRootGrants`), so its delivery — by its Artifact read, a Task's evaluation evidence or output, or a Run's
 * text closure that borrowed it — is continued only while none of them was revoked, granted again or changed since,
 * even with no read in between. Read unlocked, as the gate's other rows are: judged again at every continuation.
 */
export async function researchInputGenerations(
  db: Queryable, spaceId: string, userId: string, artifactIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const root of await researchOutputs(db, spaceId, artifactIds)) {
    const reads = await researchGateReads(db, spaceId, userId, root);
    // A closure the gate refuses: never read through it, so named as such.
    if (!reads) { out.set(root, "research:refused"); continue; }
    const of = async (kind: string, table: string, ids: readonly string[], generation: (alias: string) => string) => {
      if (!ids.length) return [];
      const found = new Map((await db.query<{ id: string; generation: string }>(
        `SELECT o.id, ${generation("o")} AS generation FROM ${table} o WHERE o.space_id=$1 AND o.id=ANY($2::varchar[])`,
        [spaceId, [...ids], userId])).rows.map(row => [row.id, row.generation]));
      return ids.map(id => `${kind}:${id}@${found.get(id) ?? "-"}`);
    };
    const grantOf = (type: string) => (alias: string) => `${alias}.access_revision::text || '|' || ${grantGenerationSql(alias, type)}`;
    const channels = reads.channels.length ? new Map((await db.query<{ id: string; connection: string }>(
      "SELECT id, source_connection_id AS connection FROM source_channels WHERE space_id=$1 AND id=ANY($2::varchar[])",
      [spaceId, reads.channels])).rows.map(row => [row.id, row.connection])) : new Map<string, string>();
    const parts = [
      ...reads.calls.map(call => `call:${call.id}:${call.project_id}:${JSON.stringify([call.call, call.items, call.channels])}`),
      ...reads.channels.map(id => `channel:${id}>${channels.get(id) ?? "-"}`),
      ...await of("object", "space_objects", reads.objects, alias => ownContentGenerationSql(alias, "space_object")),
      ...await of("run", "runs", reads.runs, grantOf("run")),
      ...await of("task", "tasks", sorted([...reads.tasks, ...reads.owners.map(owner => owner.task)]), grantOf("task")),
      // Each link by its own id: one removed and written again between two reads gives another generation.
      ...reads.owners.map(owner => `owner:${owner.artifact}>${owner.task}#${owner.link}`),
      ...await of("artifact", "artifacts", reads.artifacts, grantOf("artifact")),
      ...await of("item", "source_items", reads.items, alias => itemGenerationSql(alias)),
      ...await of("connection", "source_connections", sorted(channels.values()), grantOf("source_connection")),
      // What the producing calls' persisted reports cite, each at the generation its own gate pins.
      ...(await researchReportSourcesHeld(db, spaceId, userId, reads.calls.map(call => call.id))).generation,
    ].sort();
    out.set(root, `research:${createHash("sha256").update(parts.join("\n")).digest("hex")}`);
  }
  return out;
}

/** The Source rows a Research output rests on, as a release holds them (`researchSourceHolds`). */
export interface ResearchSourceHolds { items: string[]; snapshots: string[]; connections: string[]; evidence: string[] }

/**
 * The Source rows a release holds, in the Source writers' order and before it judges these Artifacts through their own
 * gate (`deliveredRootsUnreadable` → `sourceRootsUnreadable`, then `artifactRootGrants`), for each Research output among
 * them: the Source items every producing call of the output or of an Artifact it depends on read
 * (`progress_json.source_item_ids`, each read in full as the person alone by the unsupervised Research gate) and the
 * connections of its channels — what `researchInputGenerations` pins — and every Source item and evidence row its
 * Operations' persisted reports cite (`researchReportSources`, walked in the output's Source lineage and judged by the
 * output's gate as the person alone, `researchReportSourcesHeld`): each evidence row itself, and every Source item,
 * snapshot and connection of its whole lineage (`objectSourceLineage`: its item, origin item, snapshot and the
 * snapshot's item, the Artifact it was copied from). Held `FOR SHARE` with the reader's grants on them, a revocation,
 * re-grant or policy change of any of them committed after the read's REPEATABLE READ snapshot fails it with 40001 (it
 * runs again and sees the change), and one arriving later waits for the release's commit; a continuation's bind holds
 * them the same way before it judges the generation again. Discovered unlocked: the output's gate and generation are
 * judged again after the hold, in the same snapshot.
 */
export async function researchSourceHolds(
  db: Queryable, spaceId: string, artifactIds: readonly string[],
): Promise<ResearchSourceHolds> {
  const outputs = await researchOutputs(db, spaceId, artifactIds);
  if (!outputs.length) return { items: [], snapshots: [], connections: [], evidence: [] };
  const closure = new Set<string>();
  for (const root of outputs) for (const id of (await researchArtifactDependencyIds(db, spaceId, [root])).slice(0, 200)) closure.add(id);
  const rows = (await db.query<{ id: string; research_call_json: Record<string, unknown> | null; progress_json: Record<string, unknown> | null }>(
    `SELECT DISTINCT ON (op.id) op.id, op.research_call_json, op.progress_json FROM artifacts a
       JOIN project_operations op ON op.research_call_json IS NOT NULL AND ${researchArtifactOriginSql("a", "op")}
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) ORDER BY op.id`, [spaceId, sorted(closure)])).rows;
  const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const items = new Set<string>(), channels = new Set<string>(), evidence = new Set<string>();
  for (const row of rows) {
    const progress = record(row.progress_json), scope = record(record(row.research_call_json).scope);
    for (const id of strings(progress.source_item_ids)) items.add(id);
    for (const id of [...strings(scope.source_channel_ids), ...strings(progress.channel_ids)]) channels.add(id);
  }
  for (const cited of (await researchReportSources(db, spaceId, rows.map(row => row.id))).values()) {
    for (const id of cited.items) items.add(id);
    for (const id of cited.evidence) evidence.add(id);
  }
  const connections = new Set<string>();
  if (channels.size) {
    for (const row of (await db.query<{ connection: string }>(
      "SELECT source_connection_id AS connection FROM source_channels WHERE space_id=$1 AND id=ANY($2::varchar[])",
      [spaceId, sorted(channels)])).rows) connections.add(row.connection);
  }
  // Each cited evidence row by its whole lineage (`objectSourceLineage`, as the output's own lineage walks it): its item,
  // origin item, snapshot with the snapshot's item, the Artifact it was copied from with that Artifact's Sources, and
  // every connection on the way.
  const snapshots = new Set<string>();
  if (evidence.size) {
    const { objectSourceLineage } = await import("../retrieval/objectSourceConnections.js");
    for (const found of (await objectSourceLineage(db, spaceId, sorted(evidence).map(id => ({ resource_type: "extracted_evidence", id })))).values()) {
      for (const ref of found?.refs ?? []) {
        if (ref.resource_type === "source_item") items.add(ref.id);
        else if (ref.resource_type === "source_snapshot") snapshots.add(ref.id);
        else if (ref.resource_type === "source_connection") connections.add(ref.id);
      }
      for (const id of found?.connections ?? []) connections.add(id);
    }
  }
  return { items: sorted(items), snapshots: sorted(snapshots), connections: sorted(connections), evidence: sorted(evidence) };
}
