import type { WorkDocGroup } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { withNoteWrites } from "../knowledge/noteWriter.js";
import { Admissions, turnAdmission, turnMoment, type TurnAdmission } from "./admission.js";
import { FRAME_SECTIONS, POSITIONING, USAGE, composeTitle, parseWorkDocTitle, pm, requiredTitle, sameWords, usageFor } from "./method/betterNotesMethod.js";
import { blockHash, blockIdOf, headingLevel, mergeSystemBlocks, nameSetFolder, noteHref, renameWorkDocument, type SystemBlocks, type WorkDocRow } from "./documents.js";
import { ENTRY_COLUMNS, type WorkDocEntryRow } from "./entries.js";
import { copyMarks, entryMarks, entryVerdicts, entryWords, narrowRevokedEntries, withdrawSuggestion, type SharedCopy, type SuggestionLineage } from "./jobAuthority.js";
import { syncNavigation, untouchedSystemBlocks } from "./navigation.js";
import { lockDocument, recordChange, writeContent, type ChangeContext } from "./restructure.js";
import { namesParticular, saidIn, takesUp, tellsOf } from "./saidFrom.js";
import { listDirectories, loadSets, saveGroups } from "./sets.js";
import { loadWorkDocSettings } from "./settings.js";
import { requestUpkeep } from "./upkeepRequests.js";

/**
 * Takes what was recorded from anything now confidential back, wherever it
 * went: the records themselves, the passages written from them or by a turn
 * that held it, and what was written from those — a synthesis, a line of an
 * overview, a passage that names the document it rests on, a record made in
 * another conversation that had been given the document. It goes round until
 * nothing further is found.
 *
 * Only words the system or an Agent wrote and nobody changed are taken out. A
 * passage somebody edited is theirs and is named instead; a document's history
 * is never touched. A passage that also said something else goes whole, and the
 * other records behind it are organised again. Sources are followed by what
 * the server recorded; a passage that only names an affected document is taken
 * out where it visibly takes the withdrawn words up (`saidFrom.ts`), and named
 * as one to look at where it does not.
 *
 * Every record, word and passage goes for the marks it rests on and no other
 * (`marksIn`), and that is what is kept with the withdrawal: lifting those
 * gives it back while the person's unrelated marks still stand. Only marks
 * decide here; who reads the conversation is a limit of its own, which makes
 * nothing more or less confidential.
 */
type Block = Record<string, unknown>;
export interface Taken { records: number; passages: number; again: number; /** Documents where a passage somebody edited still says it. */ left: string[]; /** Documents written from an affected one, where nothing visibly says it. */ look: string[]; /** Folders a person named that still say it. */ folders: string[] }

const MOMENT = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const TAKEN_OUT = "部分内容已按要求撤回";
const isSource = (block: Block) => pmBlockText(block).startsWith("来源：");

/** What is taken back, each with the marks it is taken back for. */
type Causes = Map<string, Set<string>>;
interface Word { text: string; marks: ReadonlySet<string> }
function because(causes: Causes, id: string, marks: Iterable<string>): void {
  causes.set(id, new Set([...causes.get(id) ?? [], ...marks]));
}
const sizeOf = (causes: Causes) => [...causes.values()].reduce((sum, marks) => sum + 1 + marks.size, 0);

interface Doc extends WorkDocRow { trashed: boolean }

/** Every document of the Project, one in the trash included: it can be brought back as it is. */
async function everyDocument(db: Queryable, spaceId: string, projectId: string): Promise<Doc[]> {
  return (await db.query<Doc>(
    `SELECT d.note_id, so.title, d.slot_code, d.group_number, d.collection_id, d.status, d.superseded_at IS NOT NULL AS superseded, n.version, n.content_json, d.system_blocks_json, so.updated_at::text AS updated_at, so.deleted_at IS NOT NULL AS trashed
       FROM project_work_doc_documents d JOIN notes n ON n.object_id=d.note_id AND n.space_id=d.space_id JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id
      WHERE d.space_id=$1 AND d.project_id=$2 ORDER BY d.note_id`, [spaceId, projectId])).rows;
}

/** The conversations that hold what these marks are on, and the Runs that read a marked mail. */
async function holders(db: Queryable, spaceId: string, projectId: string, markIds: readonly string[]): Promise<{ sessions: string[]; runs: string[] }> {
  const runs = (await db.query<{ id: string; session_id: string | null }>(
    `SELECT DISTINCT r.id, r.session_id FROM project_confidential_marks k
       JOIN agent_data_read_logs l ON l.space_id=k.space_id AND l.owner_user_id=k.owner_user_id AND l.resource_type='gmail_message' AND l.resource_ids_json ? k.mail_message_id
       JOIN runs r ON r.id=l.run_id AND r.space_id=l.space_id AND r.project_id=$2 WHERE k.space_id=$1 AND k.kind='mail' AND k.id=ANY($3::varchar[])
     UNION SELECT DISTINCT r.id, r.session_id FROM project_work_doc_changes c
       JOIN project_work_doc_deliveries d ON d.space_id=c.space_id AND d.resource_type='note' AND d.resource_id=c.note_id AND d.delivered_at<=c.created_at JOIN runs r ON r.id=d.run_id AND r.space_id=d.space_id
      WHERE c.space_id=$1 AND c.project_id=$2 AND c.action='withdraw' AND c.detail_json->'marks' ?| $3::text[]`, [spaceId, projectId, [...markIds]])).rows;
  const sessions = (await db.query<{ id: string }>(
    `WITH RECURSIVE reach(id) AS (
       SELECT session_id FROM project_confidential_marks WHERE space_id=$1 AND id=ANY($2::varchar[])
       UNION SELECT unnest($3::varchar[])
       UNION SELECT m.session_id FROM reach JOIN messages m ON m.space_id=$1 AND m.role='system' AND m.metadata_json->'reference'->>'kind' IN ('thread','messages') AND m.metadata_json->'reference'->>'source_id'=reach.id)
     SELECT id FROM reach WHERE id IS NOT NULL`, [spaceId, [...markIds], runs.flatMap(run => run.session_id ?? [])])).rows.map(row => row.id);
  return { sessions, runs: runs.map(run => run.id) };
}

/** The caller holds the Project's setting row, so nothing is organised or written by an Agent meanwhile. */
export async function takeBack(tx: Queryable, ctx: { spaceId: string; projectId: string; runId: string; userId: string }): Promise<Taken> {
  const { spaceId, projectId } = ctx;
  // Every live mark of the Project, at the database's own precision: a record may rest on others' as well, each its maker's.
  const live = new Map((await tx.query<{ id: string; owner: string; at: string }>(`SELECT id, owner_user_id AS owner, ${MOMENT("created_at")} AS at FROM project_confidential_marks WHERE space_id=$1 AND project_id=$2 AND lifted_at IS NULL`, [spaceId, projectId])).rows.map(row => [row.id, row]));
  const marks = [...live.values()].filter(row => row.owner === ctx.userId).map(row => row.id);
  const change = { spaceId, projectId, runId: ctx.runId, userId: ctx.userId, source: "ai_adhoc" as const, reason: "confidential" };
  /** Records withdrawn, and the words nobody is to find in what the system keeps. */
  const gone: Causes = new Map(), words: Word[] = [], affected: Causes = new Map(), again = new Set<string>(), left = new Set<string>(), look = new Set<string>();
  /** Passages somebody edited that still say it. */
  const theirs = new Set<string>();
  let passages = 0, folders: string[] = [], named = false, renamed: Renamed[] = [];
  if (!marks.length) return { records: 0, passages, again: 0, left: [], look: [], folders };
  await withNoteWrites(tx, async scope => {
    for (;;) {
      const { sessions, runs } = await holders(tx, spaceId, projectId, marks), admissions = new Admissions(tx, spaceId, projectId);
      const rows = (await tx.query<WorkDocEntryRow>(
        `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.source_kind<>'shared' AND e.status<>'discarded'
            AND (e.source_session_id=ANY($3::varchar[]) OR e.source_run_id=ANY($4::varchar[])) AND NOT e.id=ANY($5::varchar[]) ORDER BY e.id FOR UPDATE`, [spaceId, projectId, sessions, runs, [...gone.keys()]])).rows;
      const found = new Map([...await entryMarks(tx, spaceId, rows, admissions)].map(([id, held]) => [id, held.map(source => source.mark_id!)] as const));
      // One its owner had confirmed for the Project is judged by its own words in the kept record's conversation as it
      // stood when they shared it, their own chat included. What they confirmed after they had made a mark, they gave in spite of it.
      const copies = (await tx.query<WorkDocEntryRow & { origin: SharedCopy["origin"]; shared_at: string }>(
        `SELECT ${ENTRY_COLUMNS}, ${MOMENT("e.created_at")} AS shared_at, jsonb_build_object('id', o.id, 'summary', o.summary, 'detail', o.detail, 'topic', o.topic, 'source_kind', o.source_kind, 'source_session_id', o.source_session_id, 'source_run_id', o.source_run_id, 'source_occurred_at', ${MOMENT("o.source_occurred_at")}) AS origin
           FROM project_work_doc_entries e JOIN project_work_doc_entries o ON o.id=e.source_entry_id AND o.space_id=e.space_id
          WHERE e.space_id=$1 AND e.project_id=$2 AND e.source_kind='shared' AND e.status<>'discarded' AND (o.source_session_id=ANY($3::varchar[]) OR o.source_run_id=ANY($4::varchar[])) AND NOT e.id=ANY($5::varchar[]) ORDER BY e.id FOR UPDATE OF e`,
        [spaceId, projectId, sessions, runs, [...gone.keys()]])).rows;
      const back: string[] = [];
      for (const copy of copies) {
        const held = await copyMarks(tx, spaceId, { words: entryWords(copy), shared_at: copy.shared_at, origin: copy.origin }, admissions);
        // Whoever shares and whoever marks holds the setting row while the time is taken, so the two are in the order they happened.
        const since = held.filter(source => source.owner_user_id !== copy.owner_user_id || (live.get(source.mark_id!)?.at ?? "") >= copy.shared_at);
        if (since.length) { back.push(copy.id); found.set(copy.id, since.map(source => source.mark_id!)); }
      }
      if (back.length) await tx.query(`UPDATE project_work_doc_entries SET status='discarded', job_id=NULL, applied_note_id=NULL, applied_version=NULL, review_reason='confidential', suggestion_json=NULL, decided_at=now(), updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, back]);
      for (const row of [...rows, ...copies]) if (found.has(row.id)) { because(gone, row.id, found.get(row.id)!); words.push({ text: entryWords(row), marks: gone.get(row.id)! }); }

      const docs = await everyDocument(tx, spaceId, projectId), known = sizeOf(affected);
      const drops = await passagesToTake(tx, { spaceId, projectId, docs, gone, words, affected, sessions, runs, admissions, left, look, theirs });
      for (const [noteId, ids] of drops) {
        const held = await lockDocument(tx, spaceId, noteId), drop = new Set(held.content.filter(block => ids.has(blockIdOf(block) ?? "")));
        const doc = docs.find(item => item.note_id === noteId)!, taken = [...drop].filter(block => !isSource(block));
        for (const block of taken) {
          words.push({ text: pmBlockText(block), marks: ids.get(blockIdOf(block)!)! });
          for (const id of held.records[blockIdOf(block)!]?.entry_ids ?? []) if (!gone.has(id)) again.add(id);
        }
        // What the document is for and how to use it is replaced, never missing.
        const content = held.content.flatMap((block): Block[] => {
          if (!drop.has(block)) return [block];
          const section = sectionAt(held.content, block);
          return section === POSITIONING ? [pm.paragraph(`${TAKEN_OUT}。`)] : section === USAGE ? [pm.paragraph(usageFor(doc.slot_code, "本主题"))] : [];
        });
        await writeContent(scope, { ...change, runId: null }, noteId, held, content, { withdrawn_blocks: ids.size });
        await tx.query(`UPDATE project_work_doc_documents SET system_blocks_json=system_blocks_json - $3::text[] - 'nav:gist' - 'nav:summary', updated_at=now() WHERE space_id=$1 AND note_id=$2`, [spaceId, noteId, [...ids.keys()]]);
        // What was given of this text before is confidential for as long as a mark it was taken out for stands: each passage by its own.
        const sets = new Map<string, string[]>();
        for (const block of taken) { const key = JSON.stringify([...ids.get(blockIdOf(block)!)!].sort()); sets.set(key, [...sets.get(key) ?? [], blockIdOf(block)!]); }
        for (const [key, blocks] of sets) await recordChange(tx, change, "withdraw", noteId, { marks: JSON.parse(key) as string[], version: held.version, blocks });
        passages += taken.length;
        because(affected, noteId, taken.flatMap(block => [...ids.get(blockIdOf(block)!)!]));
      }
      if (!found.size && !drops.size && sizeOf(affected) === known) break;
    }
    ({ named, folders, renamed } = await clearNames(tx, scope, { spaceId, projectId, words: words.map(word => word.text), affected, gone, theirs, left, change: { ...change, runId: null }, userId: ctx.userId, holding: await holders(tx, spaceId, projectId, marks) }));
    if (!gone.size && !passages && !named) return;
    const ids = [...gone.keys()];
    await tx.query(`UPDATE project_work_doc_entries SET status=CASE WHEN owner_user_id IS NULL THEN 'discarded' ELSE 'pending' END, applied_note_id=NULL, applied_version=NULL WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='applied'`, [spaceId, ids]);
    const verdicts = await entryVerdicts(tx, spaceId, projectId, (await tx.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.id=ANY($2::varchar[]) AND e.source_kind<>'shared'`, [spaceId, ids])).rows);
    // It went for the mark, whatever else keeps it from the Project as well: that is what its owner is told and what lifting the mark looks at again.
    for (const [id, verdict] of verdicts) if (verdict.restriction !== "confidential") verdicts.set(id, { admitted: false, restriction: "confidential", sources: [...verdict.sources, ...[...gone.get(id)!].map(mark => ({ kind: "confidential" as const, owner_user_id: live.get(mark)?.owner ?? null, mark_id: mark }))] });
    await narrowRevokedEntries(tx, spaceId, [...verdicts.keys()], verdicts);
    // Suggestions written with any of these, or saying what they said.
    for (const row of (await tx.query<{ id: string; suggestion_json: SuggestionLineage }>(`SELECT id, suggestion_json FROM project_work_doc_entries WHERE space_id=$1 AND project_id=$2 AND status IN ('needs_review','unplaced') AND suggestion_json IS NOT NULL`, [spaceId, projectId])).rows) {
      const lineage = Array.isArray(row.suggestion_json.entry_ids) ? row.suggestion_json.entry_ids : [];
      if (lineage.some(id => gone.has(String(id))) || repeats(JSON.stringify(row.suggestion_json), words)) await withdrawSuggestion(tx, spaceId, projectId, row);
    }
    // What stood in the same passage and is not confidential is written again by itself.
    const still = new Set((await everyDocument(tx, spaceId, projectId)).flatMap(doc => Object.values(doc.system_blocks_json).flatMap(record => record.entry_ids ?? [])));
    await tx.query(`UPDATE project_work_doc_entries SET status='pending', applied_note_id=NULL, applied_version=NULL, retry_after=NULL, updated_at=now() WHERE space_id=$1 AND id=ANY($2::varchar[]) AND status='applied' AND audience='project'`, [spaceId, [...again].filter(id => !gone.has(id) && !still.has(id))]);
    const settings = (await loadWorkDocSettings(tx, spaceId, projectId, { lock: "update" }))!;
    // Directories before the main set, whose lists name them.
    for (const set of (await loadSets(tx, settings)).reverse()) await syncNavigation(scope, set, { runId: null });
    // A line or a link somebody made theirs keeps what it says: they are told.
    for (const doc of renamed.length ? await everyDocument(tx, spaceId, projectId) : []) if (stillCalled(spaceId, doc.content_json, renamed)) left.add(doc.note_id);
  });
  if (gone.size || passages || named) await requestUpkeep(tx, spaceId, projectId);
  const titles = new Map((await everyDocument(tx, spaceId, projectId)).map(doc => [doc.note_id, doc.title]));
  const titled = (ids: Iterable<string>) => [...ids].flatMap(id => titles.get(id) ?? []).slice(0, 10);
  return { records: gone.size, passages, again: again.size, left: titled(left), look: titled([...look].filter(id => !left.has(id))), folders };
}

const repeats = (text: string, words: readonly Word[]) => words.some(item => takesUp(text, item.text));
/** The marks of the withdrawn words this takes up. */
const repeated = (text: string, words: readonly Word[]) => words.flatMap(item => takesUp(text, item.text) ? [...item.marks] : []);

function sectionAt(content: readonly Block[], block: Block): string {
  for (let i = content.indexOf(block); i >= 0; i--) if (headingLevel(content[i]!) !== null) return pmBlockText(content[i]!).trim();
  return "";
}

/** The passages of every document that rest on what is withdrawn so far, by document. */
async function passagesToTake(db: Queryable, input: {
  spaceId: string; projectId: string; docs: readonly Doc[]; gone: Causes; words: readonly Word[]; affected: Causes; sessions: readonly string[]; runs: readonly string[]; admissions: Admissions; left: Set<string>; look: Set<string>; theirs: Set<string>;
}): Promise<Map<string, Causes>> {
  const { spaceId, docs, gone, words, affected, left, look, theirs } = input;
  const runIds = [...new Set(docs.flatMap(doc => Object.values(doc.system_blocks_json).flatMap(record => record.run_id ?? [])))];
  const turns = new Map((await db.query<{ id: string; session_id: string | null }>(
    `SELECT id, session_id FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[]) AND (id=ANY($3::varchar[]) OR session_id=ANY($4::varchar[]))`, [spaceId, runIds, [...input.runs], [...input.sessions]])).rows.map(row => [row.id, row.session_id] as const));
  const marksIn = async (runId: string, text: string) => (await (await input.admissions.of({ sessionId: turns.get(runId)!, runId, until: await turnMoment(db, spaceId, runId) })).marksIn(text)).map(source => source.mark_id!);
  const entryText = new Map((await db.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.id=ANY($2::varchar[])`,
    [spaceId, [...new Set(docs.flatMap(doc => Object.values(doc.system_blocks_json).flatMap(record => record.entry_ids ?? [])))]])).rows.map(row => [row.id, entryWords(row)] as const));
  // The leads and indexes that speak for an affected document.
  const near: Causes = new Map();
  for (const doc of docs) if (affected.has(doc.note_id)) for (const place of [`${doc.collection_id} ${doc.group_number}`, `${doc.collection_id} null`, "null null"]) because(near, place, affected.get(doc.note_id)!);
  const drops = new Map<string, Causes>();
  for (const doc of docs) {
    const content = (doc.content_json.content as Block[] | undefined) ?? [], records = doc.system_blocks_json as SystemBlocks;
    const lists = new Set(Object.entries(records).flatMap(([key, record]) => key.startsWith("nav:") && key !== "nav:summary" && record.block_id ? [record.block_id] : []));
    const synthesis = records["nav:summary"]?.blocks ?? {}, speaks = near.get(`${doc.collection_id} ${doc.group_number}`);
    const drop: Causes = new Map(), loose: Block[] = [];
    for (const block of content) {
      const id = blockIdOf(block), text = pmBlockText(block).trim(), record = id ? records[id] : undefined;
      if (!id || !text || lists.has(id) || isSource(block)) continue;
      const own = record ? record.hash === blockHash(block) : synthesis[id] === blockHash(block);
      const from = record?.entry_ids ?? [];
      const marks = new Set(from.flatMap(entry => [...gone.get(entry) ?? []]));
      let rests = marks.size > 0;
      if (!rests && record?.run_id && turns.has(record.run_id)) { for (const mark of await marksIn(record.run_id, text)) marks.add(mark); rests = marks.size > 0; }
      // The lead's synthesis of a group is written from the whole of its documents: which of them a sentence rests on is not recorded.
      if (!rests && id in synthesis && speaks && doc.group_number !== null) { for (const mark of speaks) marks.add(mark); rests = true; }
      const names = record?.based_on?.some(note => affected.has(note)) ?? false;
      if (!rests && (affected.has(doc.note_id) || names || speaks) && repeats(text, words)) {
        // Records that say it themselves, and may, are their own source.
        rests = from.length ? !from.some(entry => takesUp(entryText.get(entry) ?? "", text) && repeats(entryText.get(entry) ?? "", words)) : Boolean(record) || id in synthesis;
        if (!rests && !from.length) loose.push(block);
      } else if (!rests && names) look.add(doc.note_id);
      if (!rests) continue;
      const says = repeated(text, words);
      for (const mark of says) marks.add(mark);
      if (own) { because(drop, id, marks); continue; }
      if (says.length) { left.add(doc.note_id); theirs.add(id); } else look.add(doc.note_id);
      because(affected, doc.note_id, marks);
    }
    if (loose.length) {
      const untouched = await untouchedSystemBlocks(db, spaceId, doc.note_id, loose);
      for (const block of loose) if (untouched.has(blockIdOf(block)!) && headingLevel(block) === null) because(drop, blockIdOf(block)!, repeated(pmBlockText(block), words)); else { left.add(doc.note_id); theirs.add(blockIdOf(block)!); }
    }
    if (!drop.size) continue;
    // A source line goes with the last passage it was of.
    content.forEach((block, i) => {
      if (!isSource(block) || !blockIdOf(block)) return;
      let at = i - 1;
      while (at >= 0 && drop.has(blockIdOf(content[at]!) ?? "")) at--;
      if (at < i - 1 && (at < 0 || headingLevel(content[at]!) !== null || isSource(content[at]!))) because(drop, blockIdOf(block)!, []);
    });
    drops.set(doc.note_id, drop);
  }
  return drops;
}

/** The texts of the documents as they are now that nobody took back: their own passages, without what the system frames, lists or links. */
function standing(spaceId: string, docs: readonly Doc[], theirs: ReadonlySet<string>): string[] {
  return docs.flatMap(doc => {
    const content = (doc.content_json.content as Block[] | undefined) ?? [], lists = new Set(Object.values(doc.system_blocks_json).flatMap(record => record.block_id ?? []));
    return content.flatMap(block => {
      const id = blockIdOf(block), text = pmBlockText(block).trim();
      return !text || headingLevel(block) !== null || isSource(block) || (id !== null && (lists.has(id) || theirs.has(id))) || FRAME_SECTIONS.has(sectionAt(content, block)) || linksOf(block).some(href => docs.some(other => href === noteHref(spaceId, other.note_id))) ? [] : [text];
    });
  });
}
function linksOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(linksOf);
  if (!node || typeof node !== "object") return [];
  const { marks, content } = node as { marks?: Array<{ type?: unknown; attrs?: { href?: unknown } }>; content?: unknown };
  return [...(marks ?? []).flatMap(mark => mark.type === "link" && typeof mark.attrs?.href === "string" ? [mark.attrs.href] : []), ...linksOf(content)];
}

/** A name that was changed because it said what was withdrawn, where links and folders still repeat it. */
interface Renamed { noteId: string; was: string; now: string }

/**
 * Titles, directory and group names, goals, grounds and reasons that say what was withdrawn: they are the system's to
 * word, and carry no history of their own. A name the documents still say in a passage that stands tells nothing of it.
 * A directory's name is also what its folder, its required documents, the main `00` and every link to it are called;
 * each follows, so the present documents say it nowhere. What a person named themself is left, and told.
 */
async function clearNames(db: Queryable, scope: Parameters<typeof renameWorkDocument>[0], input: {
  spaceId: string; projectId: string; words: readonly string[]; affected: Causes; gone: Causes; theirs: ReadonlySet<string>; left: Set<string>; change: ChangeContext; userId: string; holding: { sessions: readonly string[]; runs: readonly string[] };
}): Promise<{ named: boolean; folders: string[]; renamed: Renamed[] }> {
  const { spaceId, projectId, words, affected, gone } = input, renamed: Renamed[] = [], folders: string[] = [];
  let named = false;
  const docs = await everyDocument(db, spaceId, projectId);
  const known = [...standing(spaceId, docs, input.theirs), ...(await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status<>'discarded' AND NOT e.id=ANY($3::varchar[]) ORDER BY e.created_at DESC, e.id LIMIT 1000`, [spaceId, projectId, [...gone.keys()]])).rows.map(entryWords)];
  const says = (text: string) => words.some(item => namesParticular(text, item)), tells = (text: string) => says(text) || words.some(item => tellsOf(text, item, known));
  const rename = async (doc: Doc, title: string) => {
    if (title === doc.title) return;
    await renameWorkDocument(scope, { spaceId, noteId: doc.note_id, title, userId: input.userId });
    renamed.push({ noteId: doc.note_id, was: doc.title, now: title });
    doc.title = title;
    named = true;
  };
  for (const doc of docs) {
    const title = parseWorkDocTitle(doc.title);
    if (!title.ok || !affected.has(doc.note_id)) continue;
    const empty = !((doc.content_json.content as Block[] | undefined) ?? []).some(block => headingLevel(block) === null && pmBlockText(block).trim() && !FRAME_SECTIONS.has(sectionAt(doc.content_json.content as Block[], block)) && !isSource(block));
    const all = (text: string) => empty && words.some(item => takesUp(text, item));
    if (!says(title.description) && !says(title.shortWord) && !all(title.description)) continue;
    const word = says(title.shortWord) || all(title.shortWord) ? "记录" : title.shortWord;
    await rename(doc, composeTitle(doc.slot_code, { word, description: TAKEN_OUT, date: title.form === "parallel" ? title.date : null }, title.form === "numbered" ? title.version : null).normalized);
  }
  const settings = (await loadWorkDocSettings(db, spaceId, projectId, { lock: "update" }))!;
  for (const set of await loadSets(db, settings)) {
    const groups = set.groups.map((group): WorkDocGroup => {
      const { closing, ...rest } = group, grounds = closing && (closing.entry_ids.some(id => gone.has(id)) || words.some(item => takesUp([closing.core_conclusions, closing.open_questions, closing.next_depends, closing.lead_ready].join("\n"), item)));
      return { ...rest, ...(closing && !grounds ? { closing } : {}), title: tells(group.title) ? `第 ${group.number} 组` : group.title };
    });
    if (JSON.stringify(groups) !== JSON.stringify(set.groups)) { await saveGroups(db, set, groups); named = true; }
  }
  const directories = await listDirectories(db, spaceId, projectId), taken = new Set(directories.map(set => set.name!));
  for (const set of directories) {
    const made = await madeIn(db, input, set.id!);
    // Said in the turn that opened it: by that turn. Otherwise by the words of what was withdrawn.
    const confidential = async (text: string) => {
      const admission = await made;
      if (admission && !admission.withdrawn && !(await admission.marksIn(text)).length) return false;
      return tells(text) || Boolean(admission && (await admission.marksIn(text)).length && !saidIn(text, known) && !known.some(item => item.includes(text)));
    };
    const goal = await confidential(set.goal!) ? `${TAKEN_OUT}。` : set.goal!, acceptance = await confidential(set.acceptance!) ? `${TAKEN_OUT}。` : set.acceptance!;
    let name = set.name!;
    if (await confidential(name)) for (let i = 1; taken.has(name) || sameWords(name, set.name!); i++) name = i === 1 ? NAMELESS : `${NAMELESS} ${i}`;
    taken.add(name);
    const evidence = await evidenceSays(db, spaceId, set.id!, gone, words);
    if (name === set.name && goal === set.goal && acceptance === set.acceptance && !evidence) continue;
    named = true;
    await db.query(`UPDATE project_work_doc_collections SET name=$4, goal=$5, acceptance=$6, evidence_json=CASE WHEN $7 THEN NULL ELSE evidence_json END, updated_at=now() WHERE space_id=$1 AND project_id=$2 AND id=$3`,
      [spaceId, projectId, set.id, name, goal, acceptance, evidence]);
    if (name === set.name) continue;
    // Its refresh gives the folder the new name where the directory is everybody's.
    await nameSetFolder(db, { ...set, name }, false, set.name);
    const folder = (await db.query<{ name: string }>(`SELECT f.name FROM note_collections f JOIN project_work_doc_collections c ON c.folder_id=f.id AND c.space_id=f.space_id WHERE c.space_id=$1 AND c.id=$2`, [spaceId, set.id])).rows[0]?.name;
    if (folder && (folder.includes(set.name!) || tells(folder))) folders.push(folder);
    for (const doc of docs.filter(item => item.collection_id === set.id)) {
      if (doc.slot_code === "00") renamed.push({ noteId: doc.note_id, was: set.name!, now: name });
      if (doc.title === requiredTitle(doc.slot_code, set.name)) await rename(doc, requiredTitle(doc.slot_code, name));
      else if (doc.title.includes(set.name!)) input.left.add(doc.note_id);
    }
  }
  await relabel(db, scope, input, renamed);
  const reasons = (await db.query<{ id: string; reason: string }>(`SELECT id, reason FROM project_work_doc_changes WHERE space_id=$1 AND project_id=$2 AND reason IS NOT NULL AND action<>'withdraw'`, [spaceId, projectId])).rows;
  await db.query(`UPDATE project_work_doc_changes SET reason=NULL WHERE space_id=$1 AND id=ANY($2::varchar[])`, [spaceId, reasons.filter(row => words.some(item => takesUp(row.reason, item))).map(row => row.id)]);
  return { named, folders, renamed };
}
const NAMELESS = "独立目录";

/** The turn a directory was opened in, where it is one that holds what is marked; null: a pass over records opened it, or a turn that held nothing of it. */
async function madeIn(db: Queryable, input: { spaceId: string; projectId: string; holding: { sessions: readonly string[]; runs: readonly string[] } }, collectionId: string): Promise<TurnAdmission | null> {
  const run = (await db.query<{ id: string; session_id: string | null }>(
    `SELECT r.id, r.session_id FROM project_work_doc_collections c JOIN runs r ON r.id=c.created_by_run_id AND r.space_id=c.space_id WHERE c.space_id=$1 AND c.id=$2 AND (r.id=ANY($3::varchar[]) OR r.session_id=ANY($4::varchar[]))`,
    [input.spaceId, collectionId, [...input.holding.runs], [...input.holding.sessions]])).rows[0];
  return run ? turnAdmission(db, { spaceId: input.spaceId, projectId: input.projectId, sessionId: run.session_id, runId: run.id, until: await turnMoment(db, input.spaceId, run.id) }) : null;
}

/** Whether a link here still calls a document what it was called before. */
function stillCalled(spaceId: string, node: unknown, renamed: readonly Renamed[]): boolean {
  if (Array.isArray(node)) return node.some(item => stillCalled(spaceId, item, renamed));
  if (!node || typeof node !== "object") return false;
  const { text, marks, content } = node as { text?: unknown; marks?: unknown; content?: unknown }, hrefs = linksOf({ marks });
  return (typeof text === "string" && renamed.some(item => text.includes(item.was) && hrefs.includes(noteHref(spaceId, item.noteId)))) || stillCalled(spaceId, content, renamed);
}

/** Links the system wrote call a document by its title: they take the new one. */
async function relabel(db: Queryable, scope: Parameters<typeof renameWorkDocument>[0], input: { spaceId: string; projectId: string; change: ChangeContext }, renamed: readonly Renamed[]): Promise<void> {
  const { spaceId, projectId } = input;
  if (!renamed.length) return;
  const relabelled = (node: Block): Block => {
    const hrefs = linksOf({ marks: node.marks }), label = renamed.find(item => node.type === "text" && node.text === item.was && hrefs.includes(noteHref(spaceId, item.noteId)));
    return label ? { ...node, text: label.now } : Array.isArray(node.content) ? { ...node, content: (node.content as Block[]).map(relabelled) } : node;
  };
  for (const doc of await everyDocument(db, spaceId, projectId)) {
    const lists = new Set(Object.values(doc.system_blocks_json).flatMap(record => record.block_id ?? []));
    // The lists the system keeps are brought up to date by their own refresh.
    const old = ((doc.content_json.content as Block[] | undefined) ?? []).filter(block => !lists.has(blockIdOf(block) ?? "") && JSON.stringify(relabelled(block)) !== JSON.stringify(block));
    if (!old.length) continue;
    const held = await lockDocument(db, spaceId, doc.note_id), ours = await untouchedSystemBlocks(db, spaceId, doc.note_id, old, ["ai_work_docs", "ai_adhoc"]);
    if (!ours.size) continue;
    const written = await writeContent(scope, input.change, doc.note_id, held, held.content.map(block => ours.has(blockIdOf(block) ?? "") ? relabelled(block) : block), { relabelled: ours.size });
    await mergeSystemBlocks(db, spaceId, doc.note_id, Object.fromEntries(written.content.flatMap(block => { const id = blockIdOf(block), record = id && ours.has(id) ? held.records[id] : undefined; return record ? [[id!, { ...record, hash: blockHash(block) }]] : []; })));
  }
}

async function evidenceSays(db: Queryable, spaceId: string, collectionId: string, gone: Causes, words: readonly string[]): Promise<boolean> {
  const evidence = (await db.query<{ evidence: { entry_ids?: string[] } | null }>(`SELECT evidence_json AS evidence FROM project_work_doc_collections WHERE space_id=$1 AND id=$2`, [spaceId, collectionId])).rows[0]?.evidence;
  if (!evidence) return false;
  const { entry_ids, ...said } = evidence;
  return Boolean(entry_ids?.some(id => gone.has(id))) || words.some(item => takesUp(Object.values(said).flatMap(value => typeof value === "string" ? [value] : []).join("\n"), item));
}

/** Whether something these documents gave was taken back after a Run of this runtime session had it (`handoffContext.ts`). */
export async function withdrawnSince(db: Queryable, spaceId: string, runIds: readonly string[]): Promise<boolean> {
  return runIds.length > 0 && (await db.query(
    `SELECT 1 FROM project_work_doc_deliveries d JOIN project_work_doc_changes c ON c.space_id=d.space_id AND c.note_id=d.resource_id AND c.action='withdraw' AND c.created_at>=d.delivered_at
      WHERE d.space_id=$1 AND d.resource_type='note' AND d.run_id=ANY($2::varchar[]) LIMIT 1`, [spaceId, [...runIds]])).rows.length > 0;
}
