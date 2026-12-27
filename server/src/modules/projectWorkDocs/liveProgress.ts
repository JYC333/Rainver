import type { WorkDocsProgressDto } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { missingBranchSql } from "../projectFolders/missingBranchSql.js";
import { workspaceContributorsReadableSql } from "../projectFolders/workspaceContributors.js";
import { taskReadableSql } from "../tasks/releaseGate.js";
import { CONTINUATION_SECTION } from "./method/betterNotesMethod.js";
import { blockHash, blockIdOf, sectionRange, updatableSystemBlock, type WorkDocRow } from "./documents.js";

/**
 * How far work is, asked of what holds it — Tasks and saved changes — at the
 * moment of reading. The documents never state it, so nothing here is written
 * into them. Everything is what each of `readers` may read; what one of them
 * may not is as good as unknown, and unknown is never presented as a fact.
 */

const LISTED = 5, MERGED = 3, TITLE_CHARS = 40;
type TaskState = WorkDocsProgressDto["tasks"]["items"][number]["status"];
/** True only when the condition certainly holds for every reader (`$n`). */
const forEveryReader = (condition: (reader: string) => string, param: string) =>
  `NOT EXISTS (SELECT 1 FROM unnest(${param}::varchar[]) AS wd_reader(id) WHERE (${condition("wd_reader.id")}) IS NOT TRUE)`;
/** A change of this Project that its own Host's rules let every reader see. */
const changeReadable = (param: string) => forEveryReader(reader => `(h.kind <> 'remote' OR h.owner_user_id = ${reader}) AND ${workspaceContributorsReadableSql("c", reader)}`, param);
/** Landed on its target branch, with the receipt that says so; a child's work taken over by its parent is not that. */
const LANDED = `(w.parent_workspace_id IS NULL AND c.state='integrated' AND m.status='merged' AND m.merged_commit IS NOT NULL AND m.completed_at IS NOT NULL AND m.target_ref IS NOT NULL)`;
const iso = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const branchName = (ref: string) => ref.replace(/^refs\/heads\//u, "");

/** A paragraph of the continuation point whose own change has landed since it was recorded. */
export interface OutdatedPassage { block_ids: string[]; entry_ids: string[]; text: string; target: string; landed_at: string; change_ids: string[] }

/**
 * The organiser's own, untouched paragraphs in `00`'s continuation section
 * that speak of a change which has landed since. Said only when each of its
 * entries was recorded beside a change, every such change is finished and
 * readable, at least one landed, and all of the entries are older than that;
 * anything less is unknown, and the paragraph simply reads as it is. One already checked against that
 * landing (`reviewed`) is not named again.
 */
export async function outdatedContinuation(db: Queryable, input: { spaceId: string; projectId: string; top: Pick<WorkDocRow, "content_json" | "system_blocks_json"> | undefined; readers: readonly string[] }): Promise<OutdatedPassage[]> {
  const content = (input.top?.content_json.content as Array<Record<string, unknown>> | undefined) ?? [];
  const range = sectionRange(content, CONTINUATION_SECTION);
  if (!input.top || !range || !input.readers.length) return [];
  const passages: Array<{ block_ids: string[]; entry_ids: string[]; text: string; reviewed: Set<string> }> = [];
  let last: (typeof passages)[number] | null = null;
  for (const block of content.slice(range.start, range.end)) {
    const id = blockIdOf(block), record = id ? input.top.system_blocks_json[id] : undefined, text = pmBlockText(block).trim();
    if (!id || !text || !updatableSystemBlock(record) || record!.hash !== blockHash(block)) { last = null; continue; }
    if (last && last.entry_ids.join() === record!.entry_ids.join()) { last.block_ids.push(id); last.text += `\n${text}`; for (const done of record!.reviewed ?? []) last.reviewed.add(done); continue; }
    passages.push(last = { block_ids: [id], entry_ids: record!.entry_ids, text, reviewed: new Set(record!.reviewed ?? []) });
  }
  if (!passages.length) return [];
  const rows = (await db.query<{ entry_id: string; recorded_at: string; change_id: string | null; closed: boolean; landed_at: string | null; target_ref: string | null; readable: boolean }>(
    `SELECT e.id AS entry_id, ${iso("e.created_at")} AS recorded_at, c.id AS change_id, c.state IN ('integrated','no_changes','abandoned') AS closed,
            CASE WHEN ${LANDED} THEN ${iso("m.completed_at")} END AS landed_at, m.target_ref, c.id IS NULL OR ${changeReadable("$4")} AS readable
       FROM project_work_doc_entries e
       LEFT JOIN execution_workspace_runs b ON b.run_id=e.source_run_id AND b.space_id=e.space_id AND b.access_mode='write'
       LEFT JOIN workspace_change_sets c ON c.id=b.change_set_id AND c.space_id=b.space_id
       LEFT JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
       LEFT JOIN hosts h ON h.id=w.execution_host_id
       LEFT JOIN task_merges m ON m.change_set_id=c.id AND m.space_id=c.space_id
      WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.id=ANY($3::varchar[])`,
    [input.spaceId, input.projectId, [...new Set(passages.flatMap(passage => passage.entry_ids))], [...input.readers]],
  )).rows;
  return passages.flatMap(({ reviewed, ...passage }) => {
    const from = rows.filter(row => passage.entry_ids.includes(row.entry_id)), changes = from.filter(row => row.change_id);
    if (!passage.entry_ids.every(id => changes.some(row => row.entry_id === id)) || changes.some(row => !row.readable || !row.closed)) return [];
    const recorded = from.map(row => row.recorded_at).sort().at(-1)!;
    const landed = changes.filter(row => row.landed_at && row.landed_at > recorded && !reviewed.has(row.change_id!)).sort((a, b) => a.landed_at!.localeCompare(b.landed_at!));
    const latest = landed.at(-1);
    return latest ? [{ ...passage, target: branchName(latest.target_ref!), landed_at: latest.landed_at!, change_ids: [...new Set(landed.map(row => row.change_id!))] }] : [];
  });
}

/** What a look-up told of, by id: whoever keeps the words must be able to ask later whether they may (`lookedUpReleased`). */
export interface LookedUp { task_ids: string[]; change_ids: string[] }

/**
 * Tasks under way, changes saved but not merged, and the latest merges, as every
 * one of `readers` may see them. Each is filtered before it is counted or cut
 * to a page, so a number never leaves out what the page had no room for.
 */
export async function workProgress(db: Queryable, input: { spaceId: string; projectId: string; readers: readonly string[] }): Promise<{ progress: WorkDocsProgressDto; from: LookedUp }> {
  const params = [input.spaceId, input.projectId, [...input.readers]];
  const taskReadable = forEveryReader(reader => taskReadableSql("t", reader), "$3");
  const tasks = (await db.query<{ counts: Partial<Record<TaskState, number>>; ids: string[]; items: WorkDocsProgressDto["tasks"]["items"] }>(
    `WITH open AS MATERIALIZED (
       SELECT t.id, t.title, t.status, t.updated_at FROM tasks t WHERE t.space_id=$1 AND t.project_id=$2 AND t.status IN ('in_progress','waiting_for_review','blocked') AND ${taskReadable})
     SELECT (SELECT COALESCE(jsonb_object_agg(status, n), '{}'::jsonb) FROM (SELECT status, count(*)::int AS n FROM open GROUP BY status) by_status) AS counts,
            (SELECT COALESCE(array_agg(id ORDER BY id), '{}') FROM open) AS ids,
            (SELECT COALESCE(jsonb_agg(jsonb_build_object('task_id', id, 'title', title, 'status', status) ORDER BY updated_at DESC, id), '[]'::jsonb)
               FROM (SELECT * FROM open ORDER BY updated_at DESC, id LIMIT ${LISTED}) latest) AS items`, params)).rows[0]!;
  // One line per workspace, the state that needs somebody first. A child's work is its parent's to merge; one whose branch is gone has nothing left to merge.
  const unmerged = (await db.query<{ workspace_id: string; change_id: string; title: string | null; state: "saved" | "integrating" | "attention" }>(
    `SELECT workspace_id, change_id, title, state FROM (
       SELECT DISTINCT ON (w.id) w.id AS workspace_id, c.id AS change_id, c.updated_at,
              COALESCE((SELECT t.title FROM tasks t WHERE t.id=w.task_id AND t.space_id=w.space_id AND ${taskReadable}), s.title) AS title,
              CASE c.state WHEN 'blocked' THEN 'attention' WHEN 'open' THEN 'saved' ELSE 'integrating' END AS state
         FROM workspace_change_sets c
         JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
         JOIN hosts h ON h.id=w.execution_host_id
         JOIN runs r ON r.id=c.originating_run_id AND r.space_id=c.space_id
         LEFT JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
        WHERE c.space_id=$1 AND w.project_id=$2 AND w.parent_workspace_id IS NULL
          AND (c.state IN ('blocked','ready','integrating') OR (c.state='open' AND c.source_commit IS NOT NULL AND c.source_commit IS DISTINCT FROM c.base_commit AND NOT ${missingBranchSql("w.retention_json", "c.updated_at")}))
          AND ${changeReadable("$3")}
        ORDER BY w.id, c.state='blocked' DESC, c.state='open', c.sequence DESC) waiting
      ORDER BY updated_at DESC, workspace_id`, params)).rows;
  // Taken newest first and judged one by one, so who may read a merge is asked of no more of them than it takes.
  const merged = (await db.query<{ workspace_id: string; change_id: string; title: string | null; target_ref: string; landed_at: string }>(
    `SELECT c.workspace_id, c.id AS change_id, c.title, c.target_ref, c.landed_at
       FROM (SELECT c.id, c.space_id, c.workspace_id, w.execution_host_id, s.title, m.target_ref, ${iso("m.completed_at")} AS landed_at
               FROM task_merges m
               JOIN workspace_change_sets c ON c.id=m.change_set_id AND c.space_id=m.space_id
               JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id
               JOIN runs r ON r.id=c.originating_run_id AND r.space_id=c.space_id
               LEFT JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
              WHERE m.space_id=$1 AND w.project_id=$2 AND ${LANDED}
              ORDER BY m.completed_at DESC, m.id OFFSET 0) c
      WHERE EXISTS (SELECT 1 FROM hosts h WHERE h.id=c.execution_host_id AND ${changeReadable("$3")}) LIMIT ${MERGED}`, params)).rows;
  const count = (status: TaskState) => tasks.counts[status] ?? 0;
  return {
    progress: {
      tasks: { in_progress: count("in_progress"), waiting_for_review: count("waiting_for_review"), blocked: count("blocked"), items: tasks.items },
      unmerged: { count: unmerged.length, items: unmerged.slice(0, LISTED).map(({ change_id: _id, ...item }) => item) },
      merged: merged.map(({ change_id: _id, target_ref, ...item }) => ({ ...item, target: branchName(target_ref) })),
    },
    from: { task_ids: tasks.ids, change_ids: [...new Set([...unmerged, ...merged].map(item => item.change_id))].sort() },
  };
}

/**
 * Whether what was looked up may still reach every one of `readers`: each Task
 * and change it told of, asked now. One deleted since is withheld from nobody.
 */
export async function lookedUpReleased(db: Queryable, input: { spaceId: string; readers: readonly string[] } & LookedUp): Promise<boolean> {
  const withheld = async (ids: readonly string[], sql: string) => ids.length > 0 && (await db.query(sql, [input.spaceId, [...new Set(ids)], [...input.readers]])).rows.length > 0;
  if (await withheld(input.task_ids, `SELECT 1 FROM tasks t WHERE t.space_id=$1 AND t.id=ANY($2::varchar[]) AND t.deleted_at IS NULL AND NOT (${forEveryReader(reader => taskReadableSql("t", reader), "$3")}) LIMIT 1`)) return false;
  return !await withheld(input.change_ids, `SELECT 1 FROM workspace_change_sets c JOIN execution_workspaces w ON w.id=c.workspace_id AND w.space_id=c.space_id JOIN hosts h ON h.id=w.execution_host_id
    WHERE c.space_id=$1 AND c.id=ANY($2::varchar[]) AND NOT (${changeReadable("$3")}) LIMIT 1`);
}

const shortTitle = (title: string | null) => { const line = (title ?? "").replace(/\s+/gu, " ").trim(); return line ? `“${line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line}”` : "a change"; };

/** The same in one line for an Agent, which reads the Tasks themselves with `task.list`; null when there is nothing to tell. */
export function progressLine({ tasks, unmerged, merged }: WorkDocsProgressDto): string | null {
  const parts = [
    tasks.in_progress && `${tasks.in_progress} in progress`, tasks.waiting_for_review && `${tasks.waiting_for_review} waiting for review`, tasks.blocked && `${tasks.blocked} blocked`,
  ].filter(Boolean);
  const said = [
    parts.length && `Tasks: ${parts.join(", ")}`, unmerged.count && `changes saved but not merged: ${unmerged.count}`,
    merged.length && `latest merges: ${merged.map(item => `${shortTitle(item.title)} into ${item.target} on ${item.landed_at.slice(0, 10)}`).join(", ")}`,
  ].filter(Boolean);
  return said.length ? said.join("; ") : null;
}

/** What to make of a paragraph whose change has landed since. */
export const outdatedNote = (item: Pick<OutdatedPassage, "target" | "landed_at">) => `the change this speaks of was merged into ${item.target} on ${item.landed_at.slice(0, 10)}, after it was written`;
