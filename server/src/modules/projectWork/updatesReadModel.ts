import type { ServerConfig } from "../../config.js";
import { operationalAlertTargets, phdMatchNotificationSql, type OperationalAlertTargetRow } from "../notifications/operationalAlertTarget.js";
import { referenceReadableSql } from "../inquiry/problemReferences.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import type { ProjectWorkUpdate, ProjectWorkUpdateUndo, ProjectWorkUpdatesResponse } from "@rainver/protocol";
import { HttpError, dateIso, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql, runInheritedReadSql } from "../access/contentAccessSql.js";
import { assertProjectReadable, canWriteProject } from "../projects/access.js";

/**
 * The readable account of how a Project has been going.
 *
 * A filter over the same append-only stream everything else folds from, so the
 * story and the record cannot disagree. Do not add a separate
 * `project_updates` table. It could disagree, with no way afterwards to say
 * which was right.
 */

const PAGE_SIZE = 30;
// A Task closing is an update. `task.reported` has no close-out producer —
// the readable account belongs to whoever wrote one — so the acceptance is
// rendered as itself rather than given invented words.
//
// The Inquiry kinds belong here. An Agent advances a Thread directly
// (ADR 0017 §2): this is where the person sees what it did, and where they
// undo it. Task lifecycle kinds stay out — Board state is not a
// readable account, and it has its own surface.
const UPDATE_KINDS = [
  "task.reported",
  "project.reported",
  "task.accepted",
  // A done Task's change on the main branch, or stopped on
  // something a person has to see (ADR 0016 §11).
  "task.merged",
  "task.merge_blocked",
  "thread.created",
  "thread.archived",
  "thread.reopened",
  "thread.concluded",
  "thread.work_recorded",
  "thread.round_closed",
  "thread.round_closeout_reverted",
  "memory.remembered",
  "memory.revised",
  "memory.archived",
  "opportunity.matched",
  // What an Agent concluded about itself with nobody in the turn. It applies
  // unasked, so this is the surface that makes it conditional (ADR 0003 §3).
  "agent.persona_revised",
  "agent.persona_restored",
];

/**
 * What undoing each kind means. Absent here means the update records
 * something already settled and there is nothing to put back.
 */
const UNDO_ACTIONS: Record<string, ProjectWorkUpdateUndo["action"]> = {
  "thread.created": "archive_thread",
  "thread.archived": "reopen_thread",
  "thread.reopened": "archive_thread",
  "thread.concluded": "revert_iteration",
  "thread.round_closed": "revert_round_closeout",
  // Archiving is the undo for both: a revision already kept the previous
  // version, and un-revising it would be a second write dressed as a
  // reversal.
  "memory.remembered": "archive_memory",
  "memory.revised": "archive_memory",
  // Not `archive_memory`: an Agent must have some persona, so retiring the new
  // version has to bring the previous one back in the same action.
  "agent.persona_revised": "restore_memory",
};

export function updateUndoAction(eventKind: string): ProjectWorkUpdateUndo["action"] | null {
  return UNDO_ACTIONS[eventKind] ?? null;
}

/** What the Thread's own lifecycle has to be for the reversal to be possible. */
function threadUndoStillApplies(
  action: ProjectWorkUpdateUndo["action"],
  lifecycle: string | null,
): boolean {
  // Only from `archived`. Reopening a `resolved` or `rejected` Thread does
  // succeed, but `transitionLifecycle` records `thread.reopened` for that one
  // transition only — so the reversal would happen and the row would still
  // say it had not, and go on offering the button.
  if (action === "reopen_thread") return lifecycle === "archived";
  // Archiving a Thread the person has since resolved is still legal and still
  // records the reversal, so it stays offered; `superseded` is the one state
  // `transitionLifecycle` refuses outright, and archiving what is archived is
  // a no-op it also refuses.
  if (action === "archive_thread") return lifecycle !== "archived" && lifecycle !== "superseded";
  // A conclusion can only be reverted onto a Thread that is still taking
  // Iterations (`recordIteration` refuses otherwise).
  if (action === "revert_iteration" || action === "revert_round_closeout") return lifecycle === "active";
  return true;
}

/**
 * The cursor carries both ordering columns, because neither alone is a key.
 *
 * The tiebreak is `seq`, the stream's own insert sequence, not the row id:
 * `project_work_events.id` is a v4 UUID with no time component, so ordering on
 * it would put same-millisecond events — two events of one advancement chain, written
 * in one transaction — in a random order, and a keyset predicate on it would cut the
 * stream at a random point: half of the page just read comes back, and
 * everything older whose id sorts above the cursor becomes unreachable for good.
 */
function encodeCursor(occurredAt: string, seq: string): string {
  return `${occurredAt}|${seq}`;
}

function decodeCursor(cursor: string | null): { occurredAt: string; seq: string } | null {
  if (!cursor) return null;
  const at = cursor.indexOf("|");
  const occurredAt = at < 0 ? "" : cursor.slice(0, at);
  const seq = at < 0 ? "" : cursor.slice(at + 1);
  // A malformed cursor silently restarting the list would make "load more"
  // loop over page one forever, which reads as data rather than a bug.
  // `seq` stays a decimal string: it is `bigint` in the database, and parsing
  // it through a JS number would lose precision past 2^53.
  if (!occurredAt || !/^\d+$/.test(seq) || Number.isNaN(Date.parse(occurredAt))) {
    throw new HttpError(422, "Invalid updates cursor");
  }
  return { occurredAt, seq };
}

interface UpdateRow {
  id: string;
  event_kind: string;
  subject_type: string;
  subject_id: string;
  occurred_at: string;
  iteration_event_id?:string|null;
  iteration_event_data?:Record<string,unknown>|null;
  iteration_undone_by?:string|null;
  cursor_at: string;
  seq: string;
  data_json: Record<string, unknown>;
  actor_user_id: string | null;
  actor_agent_id: string | null;
  actor_user_name: string | null;
  actor_agent_name: string | null;
  actor_service: string | null;
  task_id: string | null;
  task_title: string | null;
  thread_id: string | null;
  thread_statement: string | null;
  thread_lifecycle: string | null;
  notice_id: string | null;
  notice_title: string | null;
  notice_target: OperationalAlertTargetRow | null;
  memory_id: string | null;
  memory_title: string | null;
  memory_status: string | null;
  undone_by_event_id: string | null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function summaryOf(row: UpdateRow): string {
  const explicit = str(row.data_json?.summary);
  if (explicit) return explicit;
  switch (row.event_kind) {
    // Bare, because the row already links the Task by name right beneath it.
    case "task.accepted": return "Accepted";
    case "task.merged": return `Merged into ${str(row.data_json?.main_branch) ?? "the main branch"}`;
    case "task.merge_blocked": return mergeBlockedSummary(
      str(row.data_json?.reason),
      Array.isArray(row.data_json?.overlapping_files) && (row.data_json.overlapping_files as unknown[]).length > 0,
    );
    case "thread.created": return "Question opened";
    case "thread.archived": return "Question archived";
    case "thread.reopened": return "Question reopened";
    case "thread.concluded": return str(row.data_json?.change_summary) ?? "Concluded";
    case "opportunity.matched": return row.notice_title ?? "New PhD opportunities";
    case "memory.remembered": return "Remembered something";
    case "memory.revised": return "Revised a memory";
    // No undo of its own: the entry is archived, and putting it back is done
    // from the Memory page, where the whole version chain is readable.
    case "memory.archived": return "Archived a memory";
    default: return "";
  }
}

function mergeBlockedSummary(reason: string | null, namesFiles: boolean): string {
  switch (reason) {
    case "waiting_local_changes": return namesFiles
      ? "Ready to merge, waiting for uncommitted changes in the checkout"
      : "Ready to merge, waiting for a rebase, merge or bisect of the main branch to finish";
    case "conflict": return "Not merged: conflicts with the main branch";
    case "verification_failed": return "Not merged: checks failed on the latest main branch";
    default: return "Not merged: the merge failed";
  }
}

function toUpdate(row: UpdateRow): Omit<ProjectWorkUpdate, "members"> {
  const undoAction = updateUndoAction(row.event_kind);
  return {
    id: row.id,
    event_kind: row.event_kind as ProjectWorkUpdate["event_kind"],
    occurred_at: dateIso(row.occurred_at)!,
    actor: row.actor_user_id
      ? { kind: "user" as const, id: row.actor_user_id, display_name: row.actor_user_name }
      : row.actor_agent_id
        ? { kind: "agent" as const, id: row.actor_agent_id, display_name: row.actor_agent_name }
        : { kind: null, id: null, display_name: row.actor_service },
    summary: summaryOf(row),
    outcome: str(row.data_json?.outcome) ?? (row.event_kind === "task.accepted" ? "accepted" : null),
    subject: row.task_id
      ? { type: "task" as const, id: row.task_id, title: row.task_title ?? "" }
      : row.thread_id
        ? { type: "inquiry_thread" as const, id: row.thread_id, title: row.thread_statement ?? "" }
        : row.memory_id
          ? { type: "memory_entry" as const, id: row.memory_id, title: row.memory_title ?? "" }
          : row.notice_id
            ? { type: "activity" as const, id: row.notice_id, title: "" }
            : null,
    // An undone update keeps its shape but offers no second undo: the reversal
    // is itself a row, and undoing an undo is done from that row.
    //
    // Nor does an update whose reversal could no longer apply. Archiving is
    // what undo means for a memory and only the active head can be archived,
    // so offering it on a superseded row is a button that can only fail; a
    // Thread archived from its own Area is the same story, and the same
    // answer — the state moved on outside the feed, and the feed should stop
    // offering to move it back.
    undo: undoAction && !row.undone_by_event_id
      && (row.memory_id === null || row.memory_status === "active")
      && (row.thread_id === null || threadUndoStillApplies(undoAction, row.thread_lifecycle))
      ? { action: undoAction, target_id: row.subject_id }
      : null,
    // What it replaced, when the writer recorded one. A persona revision is
    // the row that carries it: deciding whether to put the previous version
    // back needs both sides in front of the person, not one side and a link.
    previous_summary: str(row.data_json?.previous_summary),
    undone_by_event_id: row.undone_by_event_id,
  };
}

/**
 * One turn's writes of one kind, collapsed into one update.
 *
 * A decomposition the person asked for is one thing that happened. Do not
 * emit one row per item. That is the per-item ceremony the feed must not
 * repeat. Members keep their own undo so any single one
 * can still be reversed; the fold itself offers none: undoing the whole batch
 * and undoing the one that was wrong are different decisions.
 *
 * Folding is a read concern only: storage stays one row per event, and a fold
 * that spans a page boundary simply splits.
 */
function fold(rows: UpdateRow[]): ProjectWorkUpdate[] {
  const out: ProjectWorkUpdate[] = [];
  let index = 0;
  while (index < rows.length) {
    const head = rows[index]!;
    if(head.event_kind==='thread.round_closed' && head.iteration_event_id && head.iteration_event_data){
      out.push({...toUpdate(head),undo:null,members:[toUpdate(head),toUpdate({...head,id:head.iteration_event_id,event_kind:'thread.concluded',data_json:head.iteration_event_data,undone_by_event_id:head.iteration_undone_by??null})]});
      index+=1;continue;
    }
    const batchKey = str(head.data_json?.batch_key);
    let end = index + 1;
    if (batchKey) {
      while (
        end < rows.length
        && rows[end]!.event_kind === head.event_kind
        && str(rows[end]!.data_json?.batch_key) === batchKey
      ) end += 1;
    }
    const group = rows.slice(index, end);
    if (group.length === 1) {
      out.push({ ...toUpdate(head), members: null });
    } else {
      const members = group.map(toUpdate);
      out.push({
        ...toUpdate(head),
        // Derived from the head event, not from the batch key: `fold()` groups
        // only adjacent rows, so one batch interrupted by another event — or
        // split across a page — produces two folds, and keying them both on
        // the batch would give them one id, one React key and one expanded
        // state. Prefixed so it is still not its own first member's id.
        id: `fold:${head.id}`,
        summary: foldSummary(head.event_kind, group.length),
        subject: null,
        undo: null,
        undone_by_event_id: null,
        members,
      });
    }
    index = end;
  }
  return out;
}

function foldSummary(eventKind: string, count: number): string {
  switch (eventKind) {
    case "thread.created": return `Opened ${count} questions`;
    case "thread.archived": return `Archived ${count} questions`;
    case "thread.concluded": return `Concluded ${count} questions`;
    case "memory.remembered": return `Remembered ${count} things`;
    default: return `${count} updates`;
  }
}

export async function getProjectUpdates(
  db: Queryable,
  identity: SpaceUserIdentity,
  projectId: string,
  cursor: string | null,
  limit: number = PAGE_SIZE,
  config?: ServerConfig,
): Promise<ProjectWorkUpdatesResponse> {
  await assertProjectReadable(db, identity.spaceId, projectId, identity.userId);
  const after = decodeCursor(cursor);
  const pageSize = Math.min(Math.max(Math.trunc(limit), 1), PAGE_SIZE);

  const rows = await db.query<UpdateRow>(
    `SELECT e.id, e.event_kind, e.subject_type, e.subject_id, e.occurred_at,
            -- The cursor must carry the column's own precision. Do not
            -- round-trip it through a JS Date. That truncates to milliseconds,
            -- and a writer using SQL now() would then make every row inside
            -- the truncated window unreachable.
            e.occurred_at::text AS cursor_at, e.seq::text AS seq, e.data_json,
            a.user_id AS actor_user_id, a.agent_id AS actor_agent_id,
            au.display_name AS actor_user_name, ag.name AS actor_agent_name,
            a.service_name AS actor_service,
            t.id AS task_id, t.title AS task_title,
            th.object_id AS thread_id, th.statement AS thread_statement,
            th.lifecycle_status AS thread_lifecycle,
            ar.id AS notice_id,ar.title AS notice_title,
            CASE WHEN ar.id IS NOT NULL THEN jsonb_build_object(
              'project_id',ar.project_id,'owner_user_id',ar.owner_user_id,'source_trust',ar.source_trust,
              'source_task_id',ar.source_task_id,'payload_json',ar.payload_json
            ) END AS notice_target,
            me.id AS memory_id, me.title AS memory_title, me.status AS memory_status,
            undone.id AS undone_by_event_id,child.id AS iteration_event_id,child.data_json AS iteration_event_data,child_undo.id AS iteration_undone_by
       FROM project_work_events e
       JOIN actors a ON a.id = e.actor_id
       LEFT JOIN users au ON au.id = a.user_id
       LEFT JOIN agents ag ON ag.id = a.agent_id
       -- A subject the reader cannot see contributes no row: an update naming
       -- it would leak its title, which is the part worth reading.
       LEFT JOIN tasks t ON t.id = e.subject_id AND t.space_id = e.space_id
                        AND e.subject_type = 'task' AND t.deleted_at IS NULL
                        AND ${contentReadSql("task", "t", "$2")}
       LEFT JOIN inquiry_threads th ON th.object_id = e.subject_id AND th.space_id = e.space_id
                        AND e.subject_type = 'inquiry_thread'
       LEFT JOIN space_objects tho ON tho.id = th.object_id AND tho.space_id = th.space_id
                        AND ${contentReadSql("space_object", "tho", "$2")}
       -- A direct memory write is private to the person in the turn, so the
       -- gate is ownership: nobody else's updates name what they remembered.
       LEFT JOIN memory_entries me ON me.id = e.subject_id AND me.space_id = e.space_id
                        AND e.subject_type = 'memory_entry' AND me.owner_user_id = $2
                        AND me.deleted_at IS NULL
       LEFT JOIN activity_records ar ON ar.id = e.subject_id AND ar.space_id = e.space_id
                        AND ar.project_id = e.project_id AND ar.owner_user_id = $2
                        AND e.subject_type = 'activity' AND e.event_kind = 'opportunity.matched'
                        AND ${phdMatchNotificationSql("ar")}
       -- Lateral, so an event named by more than one reversal cannot
       -- duplicate its own row: a duplicate consumes a slot of the page
       -- budget, breaks the keyset cursor, and makes the fold's adjacency
       -- scan see the same row twice. Scoped to the Project as well as the
       -- Space, so nothing outside it can mark a row here undone.
       LEFT JOIN LATERAL (
         SELECT u.id
           FROM project_work_events u
          WHERE u.space_id = e.space_id AND u.project_id = e.project_id
            AND u.data_json->>'undo_of_event_id' = e.id
          LIMIT 1
       ) undone ON true
       LEFT JOIN LATERAL(SELECT c.id,c.data_json FROM project_work_events c WHERE e.event_kind='thread.round_closed' AND c.space_id=e.space_id AND c.project_id=e.project_id AND c.subject_id=e.subject_id AND c.event_kind='thread.concluded' AND c.data_json->>'closeout_id'=e.data_json->>'closeout_id' AND ${runInheritedReadSql("c.data_json->>'run_id'","c.space_id","$2")} LIMIT 1) child ON true
       LEFT JOIN LATERAL(SELECT u.id FROM project_work_events u WHERE u.space_id=e.space_id AND u.project_id=e.project_id AND u.data_json->>'undo_of_event_id'=child.id LIMIT 1) child_undo ON true
      WHERE e.space_id = $1 AND e.project_id = $3
        AND NOT(e.event_kind='thread.concluded' AND e.data_json->>'closeout_id' IS NOT NULL AND EXISTS(SELECT 1 FROM project_work_events parent WHERE parent.space_id=e.space_id AND parent.project_id=e.project_id AND parent.subject_id=e.subject_id AND parent.event_kind='thread.round_closed' AND parent.data_json->>'closeout_id'=e.data_json->>'closeout_id' AND ${runInheritedReadSql("parent.data_json->>'run_id'","parent.space_id","$2")}))
        AND (e.event_kind NOT IN ('thread.work_recorded','thread.round_closed','thread.round_closeout_reverted','thread.concluded') OR ${contentAccessLevelSql({definition:contentResourceDefinition("space_object")!,alias:"tho",userExpr:"$2"})} = 'full')
        -- The same Run term the Task work view applies. An update carries the
        -- Run's own summary text, so a Room-scoped Run's report must not reach
        -- this feed while the work view hides it.
        AND ${runInheritedReadSql("e.data_json->>'run_id'", "e.space_id", "$2")}
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(e.data_json->'reference_refs','[]'::jsonb)) update_ref WHERE NOT COALESCE(${referenceReadableSql("update_ref","$2","e.space_id","e.project_id")},false))
        AND e.event_kind = ANY ($4::text[])
        AND (e.subject_type <> 'task' OR t.id IS NOT NULL)
        AND (e.subject_type <> 'inquiry_thread' OR tho.id IS NOT NULL)
        AND (e.subject_type <> 'memory_entry' OR me.id IS NOT NULL)
        AND (e.subject_type <> 'activity' OR ar.id IS NOT NULL)
        AND ($5::timestamptz IS NULL
             OR (e.occurred_at, e.seq) < ($5::timestamptz, $6::bigint))
      ORDER BY e.occurred_at DESC, e.seq DESC
      LIMIT $7::int`,
    [
      identity.spaceId, identity.userId, projectId, UPDATE_KINDS,
      after?.occurredAt ?? null, after?.seq ?? null, pageSize + 1,
    ],
  );

  const page = rows.rows.slice(0, pageSize);
  const items = fold(page);
  if (config) {
    const notices = page.flatMap(row => row.notice_id && row.notice_target ? [{id: row.id, ...row.notice_target}] : []);
    const targets = await operationalAlertTargets(db, config, identity, notices);
    const paths = new Map(notices.map(notice => [notice.id, targets.get(notice)]));
    for (const item of items) {
      const path = paths.get(item.id);
      if (path) item.target_path = path;
    }
  }
  const last = page[page.length - 1];
  return {
    items,
    viewer_can_write: await canWriteProject(db, identity.spaceId, projectId, identity.userId),
    next_cursor: rows.rows.length > pageSize && last
      ? encodeCursor(last.cursor_at, last.seq)
      : null,
  };
}
