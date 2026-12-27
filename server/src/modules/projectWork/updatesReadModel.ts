import type { ServerConfig } from "../../config.js";
import { operationalAlertTargets, phdMatchNotificationSql, type OperationalAlertTargetRow } from "../notifications/operationalAlertTarget.js";
import { readableReferences } from "../inquiry/problemReferences.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import type { ProjectWorkUpdate, ProjectWorkUpdateUndo, ProjectWorkUpdatesResponse } from "@rainver/protocol";
import { HttpError, dateIso, withReadSnapshot, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql, runInheritedReadSql } from "../access/contentAccessSql.js";
import { assertProjectReadable, canWriteProject } from "../projects/access.js";
import { nonEmptyString } from "../routeUtils/values.js";

/**
 * The readable account of how a Project has been going.
 *
 * A filter over the same append-only stream everything else folds from, so the
 * story and the record cannot disagree. Do not add a separate
 * `project_updates` table. It could disagree, with no way afterwards to say
 * which was right.
 */

const PAGE_SIZE = 30;
// Events a reader may not see are passed over until the page is full, each step
// reading more of them at once. A page that has passed this many ends where it
// got to and says so in its cursor, so one request stays bounded and the next
// goes on from there.
const PASS_OVER_AT_ONCE = 500;
const PASS_OVER_LIMIT = 2_000;
// A Task closing is an update. `task.reported` has no close-out producer —
// the readable account belongs to whoever wrote one — so the acceptance is
// rendered as itself rather than given invented words.
//
// The Inquiry kinds belong here. An Agent advances a Thread directly
// (ADR 0017 §2): this is where the person sees what it did, and where they
// undo it. Task lifecycle kinds stay out — Board state is not a
// readable account, and it has its own surface.
export const UPDATE_KINDS = [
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

/** An event of the stream as it stands, before anything is known about what its reader may see. */
interface EventRow {
  id: string;
  event_kind: string;
  subject_type: string;
  subject_id: string;
  occurred_at: string;
  cursor_at: string;
  seq: string;
  data_json: Record<string, unknown>;
  /** As the database reads them out of `data_json`. */
  run_id: string | null;
  closeout_id: string | null;
  actor_user_id: string | null;
  actor_agent_id: string | null;
  actor_user_name: string | null;
  actor_agent_name: string | null;
  actor_service: string | null;
}

/** What the reader may see of the thing an event is about. A subject they may not see contributes no row. */
interface SubjectRow {
  task_id?: string;
  task_title?: string | null;
  thread_id?: string;
  thread_statement?: string | null;
  thread_lifecycle?: string | null;
  notice_id?: string;
  notice_title?: string | null;
  notice_target?: OperationalAlertTargetRow;
  memory_id?: string;
  memory_title?: string | null;
  memory_status?: string | null;
}

/** A round's close-out and the conclusion recorded with it. */
interface RoundEventRow { id: string; event_kind: string; subject_id: string; closeout_id: string; run_id: string | null; data_json: Record<string, unknown> }

interface UpdateRow extends EventRow, SubjectRow {
  iteration_event_id?: string | null;
  iteration_event_data?: Record<string, unknown> | null;
  iteration_undone_by?: string | null;
  undone_by_event_id: string | null;
}

function summaryOf(row: UpdateRow): string {
  const explicit = nonEmptyString(row.data_json?.summary);
  if (explicit) return explicit;
  switch (row.event_kind) {
    // Bare, because the row already links the Task by name right beneath it.
    case "task.accepted": return "Accepted";
    case "task.merged": return `Merged into ${nonEmptyString(row.data_json?.main_branch) ?? "the main branch"}`;
    case "task.merge_blocked": return mergeBlockedSummary(
      nonEmptyString(row.data_json?.reason),
      Array.isArray(row.data_json?.overlapping_files) && (row.data_json.overlapping_files as unknown[]).length > 0,
    );
    case "thread.created": return "Question opened";
    case "thread.archived": return "Question archived";
    case "thread.reopened": return "Question reopened";
    case "thread.concluded": return nonEmptyString(row.data_json?.change_summary) ?? "Concluded";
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
    outcome: nonEmptyString(row.data_json?.outcome) ?? (row.event_kind === "task.accepted" ? "accepted" : null),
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
      && (!row.memory_id || row.memory_status === "active")
      && (!row.thread_id || threadUndoStillApplies(undoAction, row.thread_lifecycle ?? null))
      ? { action: undoAction, target_id: row.subject_id }
      : null,
    // What it replaced, when the writer recorded one. A persona revision is
    // the row that carries it: deciding whether to put the previous version
    // back needs both sides in front of the person, not one side and a link.
    previous_summary: nonEmptyString(row.data_json?.previous_summary),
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
    const batchKey = nonEmptyString(head.data_json?.batch_key);
    let end = index + 1;
    if (batchKey) {
      while (
        end < rows.length
        && rows[end]!.event_kind === head.event_kind
        && nonEmptyString(rows[end]!.data_json?.batch_key) === batchKey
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

/** The next events of the stream after `after`, newest first, whoever may read them. */
async function nextEvents(
  db: Queryable, identity: SpaceUserIdentity, projectId: string,
  after: { occurredAt: string; seq: string } | null, limit: number,
): Promise<EventRow[]> {
  const rows = await db.query<EventRow>(
    `SELECT e.id, e.event_kind, e.subject_type, e.subject_id, e.occurred_at,
            -- The cursor must carry the column's own precision. Do not
            -- round-trip it through a JS Date. That truncates to milliseconds,
            -- and a writer using SQL now() would then make every row inside
            -- the truncated window unreachable.
            e.occurred_at::text AS cursor_at, e.seq::text AS seq, e.data_json,
            e.data_json->>'run_id' AS run_id, e.data_json->>'closeout_id' AS closeout_id,
            a.user_id AS actor_user_id, a.agent_id AS actor_agent_id,
            au.display_name AS actor_user_name, ag.name AS actor_agent_name,
            a.service_name AS actor_service
       FROM project_work_events e
       JOIN actors a ON a.id = e.actor_id
       LEFT JOIN users au ON au.id = a.user_id
       LEFT JOIN agents ag ON ag.id = a.agent_id
      WHERE e.space_id = $1 AND e.project_id = $2 AND e.event_kind = ANY ($3::text[])
        AND ($4::timestamptz IS NULL
             OR (e.occurred_at, e.seq) < ($4::timestamptz, $5::bigint))
      ORDER BY e.occurred_at DESC, e.seq DESC
      LIMIT $6::int`,
    [identity.spaceId, projectId, UPDATE_KINDS, after?.occurredAt ?? null, after?.seq ?? null, limit],
  );
  return rows.rows;
}

/** The close-outs and conclusions that belong to a round one of `events` closed or concluded. */
async function roundEvents(db: Queryable, identity: SpaceUserIdentity, projectId: string, events: EventRow[]): Promise<RoundEventRow[]> {
  const ofRounds = events.filter(event => event.closeout_id !== null
    && (event.event_kind === "thread.round_closed" || event.event_kind === "thread.concluded"));
  if (!ofRounds.length) return [];
  const rows = await db.query<RoundEventRow>(
    `SELECT e.id, e.event_kind, e.subject_id, e.data_json, e.data_json->>'closeout_id' AS closeout_id, e.data_json->>'run_id' AS run_id
       FROM project_work_events e
      WHERE e.space_id = $1 AND e.project_id = $2 AND e.subject_type = 'inquiry_thread' AND e.subject_id = ANY ($3::text[])
        AND e.event_kind IN ('thread.round_closed', 'thread.concluded') AND e.data_json->>'closeout_id' = ANY ($4::text[])
      ORDER BY e.occurred_at DESC, e.seq DESC`,
    [identity.spaceId, projectId, distinct(ofRounds.map(event => event.subject_id)), distinct(ofRounds.map(event => event.closeout_id!))],
  );
  return rows.rows;
}

const distinct = (values: Iterable<string>) => [...new Set(values)];

/** What the reader may see of these events' subjects, by subject type and id. One statement for each type that occurs. */
async function readableSubjects(db: Queryable, identity: SpaceUserIdentity, projectId: string, events: EventRow[]): Promise<Map<string, SubjectRow>> {
  const found = new Map<string, SubjectRow>();
  const read = async (type: string, sql: string) => {
    const ids = distinct(events.filter(event => event.subject_type === type).map(event => event.subject_id));
    if (!ids.length) return;
    const params = [identity.spaceId, identity.userId, ids];
    if (type === "activity") params.push(projectId);
    for (const row of (await db.query<SubjectRow & { id: string }>(sql, params)).rows) found.set(`${type}:${row.id}`, row);
  };
  await read("task", `SELECT t.id, t.id AS task_id, t.title AS task_title FROM tasks t
      WHERE t.space_id = $1 AND t.id = ANY ($3::text[]) AND t.deleted_at IS NULL AND ${contentReadSql("task", "t", "$2")}`);
  await read("inquiry_thread", `SELECT th.object_id AS id, th.object_id AS thread_id, th.statement AS thread_statement, th.lifecycle_status AS thread_lifecycle
       FROM inquiry_threads th JOIN space_objects tho ON tho.id = th.object_id AND tho.space_id = th.space_id
      WHERE th.space_id = $1 AND th.object_id = ANY ($3::text[]) AND ${contentReadSql("space_object", "tho", "$2")}`);
  // A direct memory write is private to the person in the turn, so the gate is
  // ownership: nobody else's updates name what they remembered.
  await read("memory_entry", `SELECT me.id, me.id AS memory_id, me.title AS memory_title, me.status AS memory_status FROM memory_entries me
      WHERE me.space_id = $1 AND me.id = ANY ($3::text[]) AND me.owner_user_id = $2 AND me.deleted_at IS NULL`);
  await read("activity", `SELECT ar.id, ar.id AS notice_id, ar.title AS notice_title, jsonb_build_object(
              'project_id',ar.project_id,'owner_user_id',ar.owner_user_id,'source_trust',ar.source_trust,
              'source_task_id',ar.source_task_id,'payload_json',ar.payload_json
            ) AS notice_target FROM activity_records ar
      WHERE ar.space_id = $1 AND ar.id = ANY ($3::text[]) AND ar.owner_user_id = $2 AND ar.project_id = $4
        AND ${phdMatchNotificationSql("ar")}`);
  return found;
}

/** Subject types an update may only be shown with. Another one (`project`) is named by the page itself. */
const GATED_SUBJECTS = ["task", "inquiry_thread", "memory_entry", "activity"];
/** Kinds that carry the Thread's own content, so a summary-level reader has no row of them. */
const FULL_THREAD_KINDS = ["thread.work_recorded", "thread.round_closed", "thread.round_closeout_reverted", "thread.concluded"];

/**
 * The events of `events` their reader may see, in the same order.
 *
 * Asked of the events in hand, one question at a time and only when one of them
 * raises it. Do not put the questions back into the statement that finds the
 * events: planning every rule for every kind of reference took a hundred times
 * longer than reading the page. Each rule is the shared generator's.
 */
async function readableUpdates(db: Queryable, identity: SpaceUserIdentity, projectId: string, events: EventRow[]): Promise<UpdateRow[]> {
  // An update carries the Run's own summary text, so a Room-scoped Run's report
  // must not reach this feed while the work view hides it: the same Run term.
  const rounds = await roundEvents(db, identity, projectId, events);
  const runIds = distinct([...events, ...rounds].flatMap(event => event.run_id ?? []));
  const runs = new Set(runIds.length ? (await db.query<{ id: string }>(
    `SELECT asked.id FROM unnest($1::text[]) AS asked(id) WHERE ${runInheritedReadSql("asked.id", "$2", "$3")}`,
    [runIds, identity.spaceId, identity.userId])).rows.map(row => row.id) : []);
  const runReadable = (event: { run_id: string | null }) => event.run_id === null || runs.has(event.run_id);
  const ofRound = (event: EventRow, kind: string) => event.closeout_id === null ? undefined : rounds.find(other => other.event_kind === kind
    && other.subject_id === event.subject_id && other.closeout_id === event.closeout_id && runReadable(other));

  // A conclusion its reader sees as part of its round's close-out is not told twice.
  let shown = events.filter(event => runReadable(event)
    && !(event.event_kind === "thread.concluded" && ofRound(event, "thread.round_closed")));

  const subjects = await readableSubjects(db, identity, projectId, shown);
  const subjectOf = (event: EventRow) => event.subject_type === "activity" && event.event_kind !== "opportunity.matched"
    ? undefined : subjects.get(`${event.subject_type}:${event.subject_id}`);
  shown = shown.filter(event => !GATED_SUBJECTS.includes(event.subject_type) || subjectOf(event));

  const wantFull = distinct(shown.filter(event => FULL_THREAD_KINDS.includes(event.event_kind)).map(event => event.subject_id));
  const full = new Set(wantFull.length ? (await db.query<{ id: string }>(
    `SELECT tho.id FROM space_objects tho WHERE tho.space_id = $1 AND tho.id = ANY ($3::text[])
        AND ${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "tho", userExpr: "$2" })} = 'full'`,
    [identity.spaceId, identity.userId, wantFull])).rows.map(row => row.id) : []);
  shown = shown.filter(event => !FULL_THREAD_KINDS.includes(event.event_kind) || full.has(event.subject_id));

  // An update is shown only while everything it refers to is. Anything but a list of references withholds it.
  const asked = new Map<string, unknown>();
  const references = shown.map(event => {
    const refs = Object.hasOwn(event.data_json, "reference_refs") ? event.data_json.reference_refs : [];
    if (!Array.isArray(refs)) return null;
    return refs.map(ref => { const key = JSON.stringify([ref?.type, ref?.id]); asked.set(key, ref); return key; });
  });
  const keys = [...asked.keys()];
  const allowed = new Set([...await readableReferences(db, identity, projectId, [...asked.values()])].map(at => keys[at]!));
  shown = shown.filter((_, index) => references[index]?.every(key => allowed.has(key)));

  const rows = shown.map((event): UpdateRow => {
    const iteration = event.event_kind === "thread.round_closed" ? ofRound(event, "thread.concluded") : undefined;
    return {
      ...event, ...subjectOf(event), id: event.id, undone_by_event_id: null,
      iteration_event_id: iteration?.id ?? null, iteration_event_data: iteration?.data_json ?? null, iteration_undone_by: null,
    };
  });
  // Scoped to the Project as well as the Space, so nothing outside it can mark a row here undone.
  const undone = new Map((await db.query<{ of: string; id: string }>(
    `SELECT DISTINCT ON (u.data_json->>'undo_of_event_id') u.data_json->>'undo_of_event_id' AS of, u.id
       FROM project_work_events u
      WHERE u.space_id = $1 AND u.project_id = $2 AND u.data_json->>'undo_of_event_id' = ANY ($3::text[])
      ORDER BY u.data_json->>'undo_of_event_id', u.occurred_at, u.seq`,
    [identity.spaceId, projectId, rows.flatMap(row => [row.id, ...row.iteration_event_id ? [row.iteration_event_id] : []])],
  )).rows.map(row => [row.of, row.id]));
  for (const row of rows) {
    row.undone_by_event_id = undone.get(row.id) ?? null;
    if (row.iteration_event_id) row.iteration_undone_by = undone.get(row.iteration_event_id) ?? null;
  }
  return rows;
}

/** One page of what the reader may see, and where the next one starts. */
async function readPage(
  db: Queryable, identity: SpaceUserIdentity, projectId: string, cursor: string | null, pageSize: number,
): Promise<{ page: UpdateRow[]; next: string | null }> {
  const found: UpdateRow[] = [];
  let after = decodeCursor(cursor);
  let passed = 0;
  // One more than the page, which says whether there is another.
  for (let size = pageSize + 1; ; size = Math.min(size * 4, PASS_OVER_AT_ONCE, PASS_OVER_LIMIT - passed)) {
    const events = await nextEvents(db, identity, projectId, after, size);
    if (events.length) found.push(...await readableUpdates(db, identity, projectId, events));
    if (found.length > pageSize) {
      const last = found[pageSize - 1]!;
      return { page: found.slice(0, pageSize), next: encodeCursor(last.cursor_at, last.seq) };
    }
    if (events.length < size) return { page: found, next: null };
    const last = events[events.length - 1]!;
    passed += events.length;
    if (passed >= PASS_OVER_LIMIT) return { page: found, next: encodeCursor(last.cursor_at, last.seq) };
    after = { occurredAt: last.cursor_at, seq: last.seq };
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
  const pageSize = Math.min(Math.max(Math.trunc(limit), 1), PAGE_SIZE);
  // One snapshot: what an event says and who may read it are asked separately,
  // and a permission taken away in between must not show the event it covered.
  const { page, next, canWrite } = await withReadSnapshot(db, async (tx) => {
    await assertProjectReadable(tx, identity.spaceId, projectId, identity.userId);
    return {
      ...await readPage(tx, identity, projectId, cursor, pageSize),
      canWrite: await canWriteProject(tx, identity.spaceId, projectId, identity.userId),
    };
  });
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
  return { items, viewer_can_write: canWrite, next_cursor: next };
}
