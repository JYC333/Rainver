import type { WorkDocCurrentDto, WorkDocsStateDto } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { canReadProject, canWriteProject, projectReaderIds } from "../projects/access.js";
import { CONTINUATION_SECTION, REQUIRED_SLOTS } from "./method/betterNotesMethod.js";
import { workDocsRunModel } from "./agentRunContract.js";
import { checkWorkDocsAgent } from "./executor.js";
import { readWorkDocSettings, resolveWorkDocsProvider, settingsAgentModel, settingsDto, settingsExecutor } from "./settings.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { documentsReadableBy, listStart, listWorkDocuments, pmToMarkdown, sectionRange, type WorkDocRow } from "./documents.js";
import { entriesVisibleTo, entryDto } from "./entries.js";
import { JOB_COLUMNS, type WorkDocJobRow } from "./consolidation.js";
import { mayShareFrom } from "./audience.js";
import { Admissions, ownToGive } from "./admission.js";
import { confidentialMarksOf } from "./confidential.js";
import { groupsFor, heldDocuments } from "./documentSources.js";
import { backfillDto, backfillsOf } from "./backfillPlan.js";
import { atPlace } from "./places.js";
import { outdatedContinuation, workProgress } from "./liveProgress.js";
import { reviewView } from "./reviews.js";
import { listDirectories } from "./sets.js";
import { entryVerdicts, suggestionIntact } from "./jobAuthority.js";

/** The most a person is shown of where work stands before they open the document, separators included. */
const CURRENT_MAX_CHARS = 1200;
const BLOCK_SEPARATOR = "\n\n";

type Block = Record<string, unknown>;
const markdownOf = (block: Block): string => pmToMarkdown({ type: "doc", content: [block] }, () => null);
/** The first sentence or line end near the start of a text. */
const SENTENCE_END = /^[\s\S]{0,200}?(?:[。！？；\n]|[.!?](?=\s))[”’」』）)]*\s*/u;

/**
 * The latest part of a node that renders within `room`, or null when none does. It is cut in the document, not in
 * its Markdown, so a list keeps its last whole items and a link or emphasis stays one; a text is cut at a sentence
 * when one ends near, never inside a character. `render` gives the whole block as it reads with this node in place.
 */
function latestPart(node: Block, render: (node: Block) => string, room: number): Block | null {
  if (render(node).length <= room) return node;
  if (typeof node.text === "string") {
    const text = node.text, from = (start: number): Block => ({ ...node, text: `…${text.slice(start)}` });
    let start = 1;
    for (let over; start < text.length && (over = render(from(start)).length - room) > 0;) start += over;
    const character = start < text.length ? new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text).containing(start) : undefined;
    if (character && character.index < start) start = character.index + character.segment.length;
    // Its address alone may leave no room: then the words without it.
    if (start >= text.length) return Array.isArray(node.marks) && node.marks.length ? latestPart({ ...node, marks: [] }, render, room) : null;
    const sentence = SENTENCE_END.exec(text.slice(start))?.[0].length ?? 0;
    return from(start + sentence < text.length ? start + sentence : start);
  }
  const children = Array.isArray(node.content) ? node.content as Block[] : [];
  const first = node.type === "orderedList" ? listStart(node) : null;
  const holding = (content: Block[], at: number): Block => ({ ...node, content, ...(first === null ? {} : { attrs: { ...node.attrs as object, start: first + at } }) });
  let kept: Block[] = [], keptAt = 0;
  for (let at = children.length - 1; at >= 0; at--) {
    const child = children[at]!, rest = kept;
    const part = latestPart(child, value => render(holding([value, ...rest], at)), room);
    if (part && (part === child || !kept.length || typeof child.text === "string")) { kept = [part, ...kept]; keptAt = at; }
    if (kept.length && part !== child) break;
  }
  return kept.length ? holding(kept, keptAt) : null;
}

/**
 * Where work stands, from the continuation section of a `00` the viewer reads.
 * New paragraphs go to its end, so a long section keeps its latest whole ones,
 * and a last one too long by itself its latest part; `truncated` says so.
 */
export function currentPosition(top: Pick<WorkDocRow, "note_id" | "content_json" | "updated_at"> | undefined): Omit<WorkDocCurrentDto, "outdated"> | null {
  if (!top) return null;
  const content = (top.content_json.content as Block[] | undefined) ?? [];
  const range = sectionRange(content, CONTINUATION_SECTION);
  if (!range) return null;
  const blocks = content.slice(range.start, range.end).filter(block => !pmBlockText(block).trim().startsWith("来源："));
  let text = "", truncated = false;
  for (const block of blocks.reverse()) {
    const whole = markdownOf(block);
    if (!whole) continue;
    const joined = text ? `${whole}${BLOCK_SEPARATOR}${text}` : whole;
    if (joined.length <= CURRENT_MAX_CHARS) { text = joined; continue; }
    truncated = true;
    const part = text ? null : latestPart(block, markdownOf, CURRENT_MAX_CHARS);
    if (part) text = markdownOf(part).trimStart();
    if (text) break;
  }
  return text || truncated ? { note_id: top.note_id, text, truncated, updated_at: top.updated_at } : null;
}

/**
 * What a Project reader sees of the Project's work documents: settings, the
 * documents they read in full (nothing about the others, not even a title),
 * the entries they may see (Project entries and their own private ones) and
 * recent jobs, and their own backfills with how far each got. A read: it writes nothing, not even the setting row a Project
 * newer than the feature gets on first write.
 */
export async function workDocsState(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<WorkDocsStateDto> {
  if (!await canReadProject(db, spaceId, projectId, userId)) throw new HttpError(404, "Project not found");
  const settings = await readWorkDocSettings(db, spaceId, projectId);
  if (!settings) throw new HttpError(404, "Project not found");
  const canWrite = await canWriteProject(db, spaceId, projectId, userId);
  const docs = await listWorkDocuments(db, spaceId, projectId, "all");
  const directories = await listDirectories(db, spaceId, projectId);
  const readable = await documentsReadableBy(db, spaceId, docs.map(doc => doc.note_id), userId);
  const present = new Set(docs.filter(doc => doc.status === "active" && !doc.superseded && doc.collection_id === null).map(doc => doc.slot_code));
  const listed = await entriesVisibleTo(db, spaceId, projectId, userId);
  // The stored audience may be stale: each Project entry's source is asked again. One that no longer admits the
  // Project is shown only to its owner, as their own private, open one (as narrowing leaves it); nobody else sees it.
  const admissions = new Admissions(db, spaceId, projectId);
  const verdicts = await entryVerdicts(db, spaceId, projectId, listed.filter(entry => entry.audience === "project"), admissions);
  const revoked = new Set([...verdicts].flatMap(([id, verdict]) => verdict.admitted ? [] : [id]));
  const entries = listed.filter(entry => !revoked.has(entry.id) || entry.owner_user_id === userId);
  // A private entry may be shared by its owner from where `shareEntry` (operations.ts) allows it, while all it rests on is theirs.
  const own = new Map<string, boolean>();
  for (const entry of entries) {
    if (entry.audience !== "private" || !entry.source_session_id || entry.status === "applied" || entry.status === "discarded") continue;
    own.set(entry.id, await mayShareFrom(db, spaceId, projectId, entry.source_session_id, entry.restriction, userId)
      && ownToGive(await admissions.of({ sessionId: entry.source_session_id, runId: entry.source_run_id, until: null }), userId));
  }
  // A suggestion's model text is shown only while every entry it was written from still stands.
  const intact = new Map<string, boolean>();
  for (const entry of entries) {
    if ((entry.status === "needs_review" || entry.status === "unplaced") && entry.suggestion_json && !revoked.has(entry.id)) intact.set(entry.id, await suggestionIntact(db, spaceId, projectId, entry.suggestion_json));
  }
  // The chosen Agent as this viewer may use it: a job runs as whoever triggers it, so its problem is theirs too.
  const choice = settingsExecutor(settings);
  const agent = choice.kind === "agent" ? await checkWorkDocsAgent(db, { spaceId, projectId, userId, agentId: choice.agent_id, profileId: choice.runtime_profile_id, model: settingsAgentModel(settings) }) : null;
  const held = await heldDocuments(db, spaceId, projectId), mine = held.filter(item => item.owner_user_id === userId);
  // What another person's own content is held for is not named here either, a group's title included.
  const withheld = new Set(held.filter(item => docs.some(doc => doc.note_id === item.note_id) && item.owner_user_id !== userId && !readable.has(item.note_id)).map(item => item.note_id));
  const said = settingsDto(settings, await resolveWorkDocsProvider(db, settings), agent);
  const readableDocs = docs.filter(doc => readable.has(doc.note_id));
  const jobs = (await db.query<WorkDocJobRow>(
    `SELECT ${JOB_COLUMNS} FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND (kind='consolidate' OR requested_by_user_id=$3)
      ORDER BY created_at DESC LIMIT 10`, [spaceId, projectId, userId],
  )).rows;
  const jobRuns = agent?.view ? (await db.query<{ id: string; contract_snapshot_json: unknown }>(
    `SELECT id, contract_snapshot_json FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[]) AND agent_id=$3`,
    [spaceId, jobs.map(job => job.run_id).filter(id => id !== null), agent.view.agent_id],
  )).rows : [];
  const jobModels = new Map(jobRuns.map(run => [run.id, workDocsRunModel(run)]));
  const top = atPlace(readableDocs.filter(doc => doc.collection_id === null), "00");
  const current = currentPosition(top);
  const reader = { spaceId, projectId, readers: [userId] };
  return {
    settings: { ...said, groups: groupsFor(said.groups, userId) },
    can_write: canWrite,
    documents: readableDocs.map(doc => ({
      note_id: doc.note_id, title: doc.title, slot_code: doc.slot_code, group_number: doc.group_number, status: doc.status,
      version: doc.version, updated_at: doc.updated_at, collection_id: doc.collection_id, superseded: doc.superseded,
    })),
    // A directory is named to whoever reads its own `00`.
    directories: directories.filter(set => readableDocs.some(doc => doc.collection_id === set.id && doc.slot_code === "00")).map(set => ({ id: set.id!, name: set.name!, goal: set.goal!, acceptance: set.acceptance!, folder_id: set.folderId, groups: groupsFor(set.groups, userId) })),
    current: current && { ...current, outdated: (await outdatedContinuation(db, { ...reader, top })).map(({ text, target, landed_at }) => ({ text, target, landed_at })) },
    progress: (await workProgress(db, reader)).progress,
    missing_required: settings.initialized_at ? REQUIRED_SLOTS.filter(slot => !present.has(slot)) : [],
    entries: entries.map(entry => revoked.has(entry.id)
      ? entryDto(entry, false, { narrowed: true, restriction: verdicts.get(entry.id)?.restriction ?? null })
      : entryDto(entry, entry.audience === "private"
        ? canWrite && settings.enabled && own.get(entry.id) === true
        : null, { suggestion: intact.get(entry.id) && entry.suggestion_json ? reviewView(entry.suggestion_json, readableDocs) : null })),
    jobs: jobs.map(job => ({
      id: job.id, kind: job.kind, status: job.status as WorkDocsStateDto["jobs"][number]["status"], run_id: job.run_id, entry_count: job.entry_count,
      range_from: job.range_from, range_to: job.range_to, truncated_at: job.truncated_at, error_code: job.error_code,
      backfill_id: job.backfill_id,
      agent_model: (job.run_id && jobModels.get(job.run_id)) || null,
      created_at: job.created_at, finished_at: job.finished_at,
    })),
    held: { note_ids: [...new Set(mine.map(item => item.note_id))], mail: mine.some(item => item.kind === "mail"),
      restorable: [...new Map(mine.flatMap(item => item.restorable ? [[item.note_id, { note_id: item.note_id, ...item.restorable }] as const] : [])).values()], others_read_project: (await projectReaderIds(db, spaceId, projectId)).some(id => id !== userId) },
    withheld_documents: withheld.size,
    confidential_marks: await confidentialMarksOf(db, spaceId, projectId, userId),
    backfills: (await backfillsOf(db, spaceId, projectId, userId)).map(backfillDto),
  };
}
