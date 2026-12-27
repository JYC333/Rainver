import { createHash } from "node:crypto";
import type { WorkDocGroup } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { projectReaderIds } from "../projects/access.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { BLOCK_ID_ATTR } from "../knowledge/noteBlockIds.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import {
  DIRECTORIES_SECTION, GOAL_SECTION, GROUP_MAP_INTRO, GROUP_MAP_SECTION, GUIDE_SECTION, INDEX_SECTION, LEGACY_GROUP_MAP_INTROS, LEGACY_LEAD_DESCRIPTION, OVERVIEW_SECTION, REQUIRED_SLOTS, composeTitle, isSharedUsage, leadDescription, newDocumentBlocks,
  parseWorkDocTitle, pm, readRequestedTitle, usageFor,
} from "./method/betterNotesMethod.js";
import {
  blockHash, blockIdOf, createWorkDocument, documentBasis, documentsReadableByAll, ensureWorkDocsStructure, listWorkDocuments, mergeSystemBlocks, nameSetFolder, noteHref, readingPosition, renameWorkDocument, restoreWorkDocument, sectionRange, type SystemBlocks,
  type WorkDocRow,
} from "./documents.js";
import { groupsFor, heldBy, holdDocuments, mergeSources, pastSources, releasedAll, soleReader, unreleasedSources, type OwnSource } from "./documentSources.js";
import { atPlace, inPlace, reinstate, settlePlaces } from "./places.js";
import type { WorkDocSettingsRow } from "./settings.js";
import { listDirectories, loadSets, projectGoal, saveGroups, type WorkDocSet } from "./sets.js";

type Block = Record<string, unknown>;

/** One line of a list the system keeps: what it is about (a document id or a group number), how it reads, and whether a person's own line already covers it. */
interface NavItem { key: string; line: string | Block[]; coveredBy: (block: Block) => boolean; /** The same as a row of a table, for a list kept as one. */ cells?: Array<string | Block[]> }

/** A line as it stands in a list, and what it is about when it is the system's own. */
interface ListLine { row: Block; about: string | undefined }

const signatureOf = (items: readonly NavItem[], table: boolean) => createHash("sha256").update(JSON.stringify(items.map(item => [item.key, table ? item.cells : item.line]))).digest("hex");
/** The lines of a list, or the rows of a table under its header. */
const rowsOf = (list: Block | undefined): Block[] => ((list?.content as Block[] | undefined) ?? []).slice(list?.type === "table" ? 1 : 0);
const linksTo = (block: Block, noteId: string): boolean => JSON.stringify(block).includes(encodeURIComponent(noteId));

/**
 * Which of these blocks the system wrote and nobody changed since, read from
 * the document's own history: the revision that brought the block in was the
 * organiser's and the block still says what it said then. It recognises the
 * index lines written before the system kept a record of them.
 */
export async function untouchedSystemBlocks(db: Queryable, spaceId: string, noteId: string, blocks: readonly Block[], by: readonly string[] = ["ai_work_docs"]): Promise<Set<string>> {
  const ids = blocks.map(blockIdOf).filter((id): id is string => id !== null);
  if (!ids.length) return new Set();
  const rows = (await db.query<{ id: string; source: string; block: Block }>(
    `SELECT DISTINCT ON (b.value->'attrs'->>$4) b.value->'attrs'->>$4 AS id, r.source, b.value AS block
       FROM note_revisions r CROSS JOIN LATERAL jsonb_array_elements(r.content_json->'content') AS b(value)
      WHERE r.space_id=$1 AND r.note_id=$2 AND b.value->'attrs'->>$4 = ANY($3::text[])
      ORDER BY b.value->'attrs'->>$4, r.version ASC`,
    [spaceId, noteId, ids, BLOCK_ID_ATTR],
  )).rows;
  const now = new Map(blocks.map(block => [blockIdOf(block), blockHash(block)]));
  return new Set(rows.filter(row => by.includes(row.source) && now.get(row.id) === blockHash(row.block)).map(row => row.id));
}

/**
 * Brings one list of one document up to date, in place. The system rewrites
 * only its own lines, each only while nobody changed it. A line a person edited
 * or added is theirs and stays where it is, what they took out stays out, and
 * the lines beside it are kept up as before; what is new goes to the end. Ours
 * is one that says what we wrote, so a line moved to another list is theirs. A
 * list they removed, or one whose lines were never recorded, is theirs whole:
 * only what is new is added, in a list of the system's own.
 */
async function syncList(scope: NoteWriteScope, input: {
  spaceId: string; doc: WorkDocRow; runId: string | null; role: string; section: string; items: readonly NavItem[];
  /** Lines of this kind an earlier release wrote one by one, folded into the one list when still untouched. */
  legacy: (block: Block) => boolean;
  /** Kept as a table with these headings. A list a person's lines stand in stays the list it is. */
  columns?: readonly string[];
  /** Nothing new is listed: only what the list says already is kept true. */
  closed?: boolean;
}): Promise<void> {
  const { db } = scope;
  await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE", [input.spaceId, input.doc.note_id]);
  const row = (await db.query<{ version: number; content_json: Block; system_blocks_json: SystemBlocks }>(
    `SELECT n.version, n.content_json, d.system_blocks_json FROM notes n JOIN project_work_doc_documents d ON d.note_id=n.object_id AND d.space_id=n.space_id
      WHERE n.object_id=$1 AND n.space_id=$2 FOR UPDATE OF n`, [input.doc.note_id, input.spaceId],
  )).rows[0];
  if (!row) return;
  const content = Array.isArray(row.content_json?.content) ? row.content_json.content as Block[] : [];
  const range = sectionRange(content, input.section);
  const end = range?.end ?? content.length;
  const section = range ? content.slice(range.start, end) : [];
  const key = `nav:${input.role}`;
  const record = row.system_blocks_json[key];
  const standing = record?.block_id ? content.find(block => blockIdOf(block) === record.block_id) : undefined;
  const kept = standing && blockHash(standing) === record!.hash ? standing : undefined;
  // A person's lines stand among the system's: each line of ours is known by what it said when written.
  const shared = standing && !kept && record!.rows && (standing.type === "bulletList" || standing.type === "table") ? standing : undefined;
  const asTable = shared ? shared.type === "table" : input.columns !== undefined;
  const mine = new Map(Object.entries(shared ? record!.rows! : {}).map(([about, hash]) => [hash, about]));
  const lines = rowsOf(shared).map((row): ListLine => { const hash = blockHash(row), about = mine.get(hash); mine.delete(hash); return { row, about }; });
  const candidates = record ? [] : section.filter(input.legacy);
  const offered = input.closed ? input.items.filter(item => record ? record.items?.includes(item.key) : candidates.some(item.coveredBy)) : input.items;
  const untouched = await untouchedSystemBlocks(db, input.spaceId, input.doc.note_id, candidates);
  const own = kept ? [kept] : shared ? [shared] : candidates.filter(block => untouched.has(blockIdOf(block) ?? ""));
  const others = [...section.filter(block => !own.includes(block)), ...lines.filter(line => line.about === undefined).map(line => line.row)];
  const covered = (item: NavItem) => others.some(item.coveredBy);
  // A list a person changed or removed: what it held and is no longer listed was taken out on purpose.
  const live = new Set(offered.map(item => item.key));
  const dismissed = [...new Set([...(record?.dismissed ?? []), ...(record && !kept ? (record.items ?? []).filter(id => !lines.some(line => line.about === id) && !offered.some(item => item.key === id && covered(item))) : [])])].filter(id => live.has(id));
  // A line of ours still standing among theirs stays, also beside a copy or a line of their own on the same thing.
  const items = offered.filter(item => (lines.some(line => line.about === item.key) || !covered(item)) && !dismissed.includes(item.key));
  const signature = signatureOf(items, asTable);
  const recorded = (list: Block | undefined) => Object.fromEntries(items.map((item, i) => [item.key, blockHash(rowsOf(list)[i]!)]));
  if (record && record.signature === signature && (kept || !items.length)) {
    if (kept && !record.rows && rowsOf(kept).length === items.length) await mergeSystemBlocks(db, input.spaceId, input.doc.note_id, { [key]: { ...record, rows: recorded(kept) } });
    return;
  }
  if (!record && !own.length && !items.length) return;
  const drop = new Set(own);
  const head = asTable ? [shared ? (shared.content as Block[])[0]! : pm.row(input.columns!, true)] : [];
  // A person may have added a column: a new row has as many cells as the table does.
  const width = (head[0]?.content as Block[] | undefined)?.length ?? 0;
  const fresh = asTable ? items.map(item => pm.row(Array.from({ length: width }, (_, i) => item.cells?.[i] ?? ""))) : rowsOf(pm.bullets(items.map(item => item.line)));
  const theirs = lines.some(line => line.about === undefined);
  const ours = items.map((item, i): ListLine => ({ row: fresh[i]!, about: item.key }));
  // Theirs where they stand, ours in place of what each said before, what is new at the end.
  const arranged = shared ? [...lines.flatMap(line => line.about === undefined ? [line] : ours.filter(own => own.about === line.about)), ...ours.filter(own => !lines.some(line => line.about === own.about))] : ours;
  const list: Block | null = arranged.length ? { ...(shared ?? { type: asTable ? "table" : "bulletList" }), content: [...head, ...arranged.map(line => line.row)], ...(own[0] ? { attrs: { ...(shared?.attrs as Record<string, unknown> | undefined), [BLOCK_ID_ATTR]: blockIdOf(own[0]) } } : {}) } : null;
  if (shared && list && record!.hash === "" && record!.signature === signature && blockHash(list) === blockHash(shared)) return;
  const first = own.length ? content.indexOf(own[0]!) : end;
  const lead = !range && list ? [pm.heading(2, input.section)] : [];
  const nextContent = [...content.slice(0, first).filter(block => !drop.has(block)), ...lead, ...(list ? [list] : []), ...content.slice(first).filter(block => !drop.has(block))];
  let written = content;
  if (own.length || list) {
    const result = await scope.write({
      spaceId: input.spaceId, noteId: input.doc.note_id, expectVersion: row.version,
      content: { kind: "doc", doc: { ...row.content_json, type: "doc", content: nextContent } },
      source: "ai_work_docs", runId: input.runId, userId: null, diff: { work_docs: { navigation: input.role, item_count: items.length } },
    });
    if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
    written = (result.note.content_json.content as Block[] | undefined) ?? [];
  }
  const block = list ? written[first + lead.length] : undefined;
  const rows = Object.fromEntries(arranged.flatMap(({ about }, i) => about === undefined ? [] : [[about, blockHash(rowsOf(block)[i]!)]]));
  await mergeSystemBlocks(db, input.spaceId, input.doc.note_id, { [key]: { hash: block && !theirs ? blockHash(block) : "", rows, block_id: (block && blockIdOf(block)) ?? undefined, entry_ids: [], items: items.map(item => item.key), dismissed, signature } });
}

/**
 * Brings what earlier releases wrote into every document up to this one, only
 * where it still stands word for word as the system wrote it: the one shared
 * sentence on use becomes this document's own, 00's group rule the present one,
 * and 00 gains the section its goal goes in.
 */
async function refreshFrame(scope: NoteWriteScope, spaceId: string, doc: WorkDocRow, runId: string | null): Promise<void> {
  const frame = (block: Block) => { const text = pmBlockText(block); return block.type === "paragraph" && (isSharedUsage(text) || (doc.slot_code === "00" && LEGACY_GROUP_MAP_INTROS.includes(text))); };
  const old = (block: Block) => frame(block) || (doc.slot_code === "00" && block.type === "heading" && pmBlockText(block) === "展开与汇总模式");
  if (!((doc.content_json.content as Block[] | undefined) ?? []).some(old)) return;
  const row = (await scope.db.query<{ version: number; content_json: Block }>(`SELECT version, content_json FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE`, [doc.note_id, spaceId])).rows[0];
  const content = Array.isArray(row?.content_json?.content) ? row!.content_json.content as Block[] : [];
  // The two general modes 00 used to explain; each group now says its own in the map.
  const modes = sectionRange(content, "展开与汇总模式");
  const general = doc.slot_code === "00" && modes ? content.slice(modes.start - 1, modes.end) : [];
  const own = await untouchedSystemBlocks(scope.db, spaceId, doc.note_id, [...content.filter(frame), ...general]);
  const dropped = general.length > 0 && general.every(block => own.has(blockIdOf(block) ?? "")) ? new Set(general) : new Set<Block>();
  const ours = content.filter(block => frame(block) && own.has(blockIdOf(block) ?? ""));
  if (!ours.length && !dropped.size) return;
  const title = parseWorkDocTitle(doc.title);
  const usage = usageFor(doc.slot_code, title.ok ? title.shortWord : doc.title);
  const next = content.filter(block => !dropped.has(block)).map(block => !ours.includes(block) ? block : { ...pm.paragraph(isSharedUsage(pmBlockText(block)) ? usage : GROUP_MAP_INTRO), attrs: block.attrs });
  await scope.write({
    spaceId, noteId: doc.note_id, expectVersion: row!.version, source: "ai_work_docs", runId, userId: null, diff: { work_docs: { navigation: "frame" } },
    content: { kind: "doc", doc: { ...row!.content_json, type: "doc", content: next } },
  });
}

/** A lead still under the name every lead once got takes one that says what it leads. Its number, id and links stay. */
async function renameLegacyLead(scope: NoteWriteScope, spaceId: string, lead: WorkDocRow, group: WorkDocGroup): Promise<boolean> {
  if (!lead.title.endsWith(`：${LEGACY_LEAD_DESCRIPTION}`)) return false;
  const parsed = parseWorkDocTitle(lead.title);
  if (!parsed.ok) return false;
  const title = composeTitle(lead.slot_code, { word: parsed.shortWord, description: leadDescription(group.title), date: null }).normalized;
  await renameWorkDocument(scope, { spaceId, noteId: lead.note_id, title, userId: null });
  return true;
}

const GROUP_BASIS: Record<NonNullable<WorkDocGroup["basis"]>, string> = { process: "工序", content: "内容" };
const GROUP_MODE: Record<NonNullable<WorkDocGroup["mode"]>, string> = { expand: "展开：先统领后细节", summarise: "汇总：先细节后统领" };

/** One group in 00's map: what kind it is, how it is written, what it builds on, and — once it ended — on what grounds. */
function groupLine(group: WorkDocGroup, previous: WorkDocGroup | undefined): string {
  const upstream = group.depends_on ?? (previous ? [previous.number] : []);
  const facts = [group.status === "open" ? "进行中" : "已收束", group.basis && GROUP_BASIS[group.basis], group.mode && GROUP_MODE[group.mode],
    upstream.length ? `承接第 ${upstream.join("、")} 组` : previous ? "与其他组并行" : null].filter(Boolean);
  const grounds = group.status === "closed" && group.closing ? `；收束依据：${group.closing.core_conclusions}` : "";
  return `第 ${group.number} 组：${group.title}（${facts.join("，")}${grounds}）`;
}

const indexItem = (spaceId: string, doc: WorkDocRow): NavItem => ({
  key: doc.note_id,
  line: [pm.link(doc.status === "deprecated" ? `已废弃：${doc.title}` : doc.superseded ? `旧版：${doc.title}` : doc.title, noteHref(spaceId, doc.note_id))],
  // A person's own line covers a document however they worded it, except that a deprecated one must read as such.
  coveredBy: block => linksTo(block, doc.note_id) && (doc.status === "active" || pmBlockText(block).includes("废弃")),
});

/** What the navigation of one set goes by. */
interface SetView {
  /** The live documents every Project reader reads in full. */
  docs: WorkDocRow[];
  /** Every live document of the set, whoever reads it: counted and numbered, never named by itself. */
  all: WorkDocRow[];
  /** Whom each document that rests on one person's own content is kept to, and by what. */
  held: Map<string, OwnSource[]>;
  /** The person who reads the Project alone. */
  reader: string | null;
}

/** `only`: as this person alone reads it. */
async function viewOf(db: Queryable, set: Pick<WorkDocSet, "spaceId" | "projectId" | "id">, only?: string | null): Promise<SetView> {
  const all = await listWorkDocuments(db, set.spaceId, set.projectId, set.id), everybody = await projectReaderIds(db, set.spaceId, set.projectId);
  const readers = only ? everybody.filter(id => id === only) : everybody;
  const shown = await documentsReadableByAll(db, set.spaceId, all.map(doc => doc.note_id), readers);
  return { all, docs: all.filter(doc => shown.has(doc.note_id)), held: await unreleasedSources(db, set.spaceId, all.map(doc => doc.note_id)), reader: soleReader(readers) };
}
const ownerOf = (view: Pick<SetView, "held">, doc: Pick<WorkDocRow, "note_id">) => heldBy(view.held.get(doc.note_id));
/** Whether a list in `host` may name `doc`: one everybody reads names nothing held, one that is held also what is held for the same person. */
const mayName = (view: Pick<SetView, "held">, host: WorkDocRow, doc: WorkDocRow) => [null, ownerOf(view, host)].includes(ownerOf(view, doc));

/**
 * What was kept back of a group is told again once its owner has released all it came from, and on nothing less: that
 * its documents were deleted, deprecated or moved away releases nothing, and releasing the ones that are left does not
 * release the ones that are gone. A group nothing was held in by itself — one taken over with documents that moved to a
 * directory — is told with everything its owner ever kept, or with their release of all (`releaseNames`).
 */
async function openReleasedGroups(db: Queryable, set: WorkDocSet): Promise<WorkDocGroup[]> {
  if (!set.groups.some(group => group.held_by || group.closing?.held_by)) return set.groups;
  const past = await pastSources(db, set.spaceId, set.projectId, set.id), all = await releasedAll(db, set.spaceId, set.projectId);
  const released = (owner: string, from: (source: typeof past[number]) => boolean) => {
    const of = past.filter(source => source.owner_user_id === owner && from(source));
    return of.length ? of.every(source => source.released) : all.has(owner);
  };
  const groups = set.groups.map(group => {
    const { held_by, closing, ...rest } = group;
    // A document whose group is not known could have been in this one.
    const keptTitle = held_by && !released(held_by, source => source.group_number === group.number || (source.group_number === null && !REQUIRED_SLOTS.includes(source.slot_code ?? "")));
    const keptGrounds = closing?.held_by && !released(closing.held_by, () => true);
    const { held_by: _by, ...grounds } = closing ?? { held_by: undefined };
    return { ...rest, ...(closing ? { closing: keptGrounds ? closing : grounds as typeof closing } : {}), ...(keptTitle ? { held_by } : {}) };
  });
  if (groups.some((group, i) => group.held_by !== set.groups[i]!.held_by || group.closing?.held_by !== set.groups[i]!.closing?.held_by)) await saveGroups(db, { ...set, groups }, groups);
  return groups;
}

/**
 * Gives a group the lead its guide needs. One in the trash returns as it was;
 * only one that is really gone is made anew. A group whose only lead is kept to
 * somebody who no longer reads the Project alone gets one for everybody, which
 * says nothing of what is kept.
 */
async function ensureLead(scope: NoteWriteScope, set: WorkDocSet, folderId: string, view: SetView, group: WorkDocGroup, runId: string | null): Promise<boolean> {
  const slot = `${group.number}0`, input = { spaceId: set.spaceId, projectId: set.projectId, folderId, collectionId: set.id };
  const members = view.docs.filter(doc => doc.status === "active" && doc.group_number === group.number && doc.slot_code !== slot);
  // One a person keeps to fewer readers by their own hand is still the group's.
  if (view.all.some(doc => doc.slot_code === slot && doc.status === "active" && !doc.superseded && [null, view.reader].includes(ownerOf(view, doc)))) return false;
  if (group.status === "closed" && !members.length) return false;
  // What the group was named after: with none of it left there is nothing to hold the lead by, so it is not named by it, its owner's own reading or not.
  const named = group.held_by ? view.all.filter(doc => doc.status === "active" && doc.group_number === group.number && ownerOf(view, doc) === group.held_by).flatMap(doc => view.held.get(doc.note_id)!) : [];
  const withheld = Boolean(group.held_by) && (group.held_by !== view.reader || !named.length);
  if (withheld && !members.length) return false;
  if (await restoreWorkDocument(scope, { ...input, slot, reader: view.reader }) || await reinstate(scope.db, { ...input, slot, reader: view.reader })) return true;
  const title = composeTitle(slot, { ...readRequestedTitle(withheld ? LEAD_WITHOUT_TITLE : `${group.title}：${leadDescription(group.title)}`, "统领"), date: null });
  const made = await createWorkDocument(scope, { ...input, title: title.normalized, slotCode: slot, groupNumber: group.number, runId,
    blocks: newDocumentBlocks(title, withheld ? `第 ${group.number} 组的统领：这一组解决什么、得出什么，以及从哪篇读起。` : `第 ${group.number} 组“${group.title}”的统领：这一组解决什么、得出什么，以及从哪篇读起。`) });
  // A lead named after one person's own content, or in a directory that is wholly theirs, is theirs as well.
  const top = atPlace(view.docs, "00");
  const sources = !withheld && named.length ? named : set.id !== null && top ? view.held.get(top.note_id) ?? [] : [];
  await holdDocuments(scope.db, { spaceId: set.spaceId, projectId: set.projectId, noteIds: [made.id], sources: mergeSources(sources) });
  return true;
}
const LEAD_WITHOUT_TITLE = "统领：本组的综述与导读";

/**
 * Keeps the navigation true after every change of the documents: 00's index
 * (every live document, a deprecated one marked) and group map, and each group
 * lead's guide and overview. It also fills in what earlier releases left out. Only documents
 * every Project reader reads in full are named, and only such documents are
 * written. A list everybody reads says nothing of what is held for one person —
 * no title, directory, goal, group title or ground of closing — so it never has
 * to be held itself; one that is held names that person's others too.
 * `ensureLeads` gives a group with documents the lead its guide needs. `keptTo`:
 * a directory that is this person's alone, just made again beside other
 * readers; only what is kept to them is written, as they read it.
 * The caller holds the Project's setting row.
 */
export async function syncNavigation(scope: NoteWriteScope, set: WorkDocSet, options: { runId: string | null; ensureLeads?: boolean; keptTo?: string | null }): Promise<void> {
  const { db } = scope;
  let view = await viewOf(db, set, options.keptTo);
  await nameSetFolder(db, set, view.docs.some(doc => doc.slot_code === "00" && doc.status === "active" && ownerOf(view, doc) === null));
  // A directory whose own `00` not every reader reads is not theirs to know of.
  if (set.id !== null && !atPlace(view.docs, "00")) return;
  const input = { ...options, spaceId: set.spaceId, projectId: set.projectId, folderId: set.folderId, groups: await openReleasedGroups(db, set) };
  if (input.ensureLeads && input.folderId) {
    let made = false;
    for (const group of input.groups) made = await ensureLead(scope, { ...set, groups: input.groups }, input.folderId, view, group, input.runId) || made;
    if (made) { await settlePlaces(db, set.spaceId, set.projectId); view = await viewOf(db, set, options.keptTo); }
  }
  /** What the lists are kept up in: one that gave its place away takes nothing new, and says nothing that may not be said any more. */
  const present = (doc: WorkDocRow) => inPlace(doc, ownerOf(view, doc) !== null);
  const written = (doc: WorkDocRow) => doc.status === "active" && (!options.keptTo || ownerOf(view, doc) === options.keptTo);
  for (const doc of view.docs) if (written(doc) && present(doc)) await refreshFrame(scope, input.spaceId, doc, input.runId);
  let renamed = false;
  for (const group of input.groups) for (const lead of view.docs.filter(doc => doc.slot_code === `${group.number}0` && written(doc) && present(doc))) renamed = await renameLegacyLead(scope, input.spaceId, lead, groupsFor([group], ownerOf(view, lead))[0]!) || renamed;
  if (renamed) view = await viewOf(db, set, options.keptTo);
  const { docs } = view;
  // An earlier one is listed after what is present, before what is deprecated.
  const order = (doc: WorkDocRow) => doc.status === "active" && doc.superseded ? 94 : readingPosition(doc.slot_code, doc.group_number) ?? 200;
  const ordered = [...docs].sort((a, b) => order(a) - order(b));
  for (const top of docs.filter(doc => doc.slot_code === "00" && written(doc))) {
    const viewer = ownerOf(view, top), groups = groupsFor(input.groups, viewer), closed = !present(top);
    const said = (key: string, line: string | null | undefined, label = ""): NavItem[] => { const text = line?.replace(/\s+/gu, " ").trim(); return text ? [{ key, line: label + text, coveredBy: block => pmBlockText(block).replace(/\s+/gu, " ").includes(text) }] : []; };
    const directories = set.id === null ? await directoryItems(db, input.spaceId, input.projectId, viewer) : [];
    const goal = set.id === null
      ? said("goal", await projectGoal(db, input.spaceId, input.projectId))
      : [...said("goal", set.goal, "目标："), ...said("acceptance", set.acceptance, "验收标准："), ...await homeItem(db, input.spaceId, input.projectId, viewer)];
    await syncList(scope, { spaceId: input.spaceId, doc: top, closed, runId: input.runId, role: "goal", section: GOAL_SECTION, legacy: () => false, items: goal });
    if (directories.length || top.system_blocks_json["nav:directories"]) {
      await syncList(scope, { spaceId: input.spaceId, doc: top, closed, runId: input.runId, role: "directories", section: DIRECTORIES_SECTION, legacy: () => false, items: directories });
    }
    await syncList(scope, { spaceId: input.spaceId, doc: top, closed, runId: input.runId, role: "index", section: INDEX_SECTION,
      items: ordered.filter(doc => doc.note_id !== top.note_id && mayName(view, top, doc)).map(doc => indexItem(input.spaceId, doc)), legacy: block => block.type === "bulletList" });
    await syncList(scope, { spaceId: input.spaceId, doc: top, closed, runId: input.runId, role: "groups", section: GROUP_MAP_SECTION,
      items: groups.map((group, index) => ({
        key: String(group.number),
        line: groupLine(group, groups[index - 1]),
        coveredBy: block => { const text = pmBlockText(block); return text.includes(`第 ${group.number} 组`) && !text.includes(group.status === "open" ? "已收束" : "进行中"); },
      })), legacy: block => block.type === "paragraph" && /^第 \d+ 组：/u.test(pmBlockText(block)) });
  }
  for (const group of input.groups) for (const lead of docs.filter(doc => doc.slot_code === `${group.number}0` && written(doc))) {
    const closed = !present(lead), members = ordered.filter(doc => doc.slot_code !== lead.slot_code && doc.status === "active" && doc.group_number === group.number && mayName(view, lead, doc));
    await syncList(scope, { spaceId: input.spaceId, doc: lead, closed, runId: input.runId, role: "guide", section: GUIDE_SECTION, items: members.map(doc => indexItem(input.spaceId, doc)), legacy: () => false });
    // What each document says, as last put in one line (`leads.ts`); one that has none yet is still listed.
    await syncList(scope, { spaceId: input.spaceId, doc: lead, closed, runId: input.runId, role: "overview", section: OVERVIEW_SECTION, legacy: () => false, columns: ["编号", "文档", "一句话", "状态"],
      items: members.map(doc => {
        const item = indexItem(input.spaceId, doc), gist = doc.system_blocks_json["nav:gist"]?.text;
        const title = parseWorkDocTitle(doc.title);
        const name = title.ok ? doc.title.replace(/^(?:\d{2,3}\.\s*|\d{6}-)/u, "") : doc.title;
        return { ...item, line: gist ? [...item.line as Block[], { type: "text", text: `：${gist}` }] : item.line,
          cells: [title.ok && title.form === "parallel" ? title.date : doc.slot_code, [pm.link(name, noteHref(input.spaceId, doc.note_id))], gist ?? "", documentBasis(doc) ? "有内容" : "待补充"] };
      }) });
  }
}

/** The directories of their own as a main `00` names them: each by its top document, with its goal. One that is `viewer`'s alone is named only in what is theirs. */
async function directoryItems(db: Queryable, spaceId: string, projectId: string, viewer: string | null): Promise<NavItem[]> {
  const items: NavItem[] = [];
  for (const directory of await listDirectories(db, spaceId, projectId)) {
    const top = await topOf(db, spaceId, projectId, directory.id, viewer);
    if (top) items.push({ key: top.note_id, line: [pm.link(directory.name!, noteHref(spaceId, top.note_id)), { type: "text", text: `：${directory.goal!.replace(/\s+/gu, " ").trim()}` }], coveredBy: block => linksTo(block, top.note_id) });
  }
  return items;
}

/** A set's `00`, while every Project reader reads it in full and it is not kept to anybody but `viewer`. */
async function topOf(db: Queryable, spaceId: string, projectId: string, set: string | null, viewer: string | null): Promise<WorkDocRow | undefined> {
  const view = await viewOf(db, { spaceId, projectId, id: set });
  const tops = view.docs.filter(doc => doc.slot_code === "00" && doc.status === "active" && !doc.superseded && [null, viewer].includes(ownerOf(view, doc)));
  return tops.find(doc => ownerOf(view, doc) === viewer) ?? tops[0];
}

/** The way back from a directory of its own to the main `00`. */
async function homeItem(db: Queryable, spaceId: string, projectId: string, viewer: string | null): Promise<NavItem[]> {
  const top = await topOf(db, spaceId, projectId, null, viewer);
  return top ? [{ key: "home", line: [{ type: "text", text: "所属项目的总目录：" }, pm.link(top.title, noteHref(spaceId, top.note_id))], coveredBy: block => linksTo(block, top.note_id) }] : [];
}

/**
 * The required documents of every set, there and named in the navigation: what
 * every organisation starts from, and every document a person has written. A
 * directory that is one person's stays theirs, whoever reads the Project and
 * whichever of its documents they have released: what it lacks is made for them
 * alone, for its name, goal and acceptance are told in its `00`.
 */
export async function ensureStructure(scope: NoteWriteScope, settings: Pick<WorkDocSettingsRow, "space_id" | "project_id" | "folder_id" | "groups_json">): Promise<{ created: number; restored: number; folderId: string }> {
  const total = { created: 0, restored: 0, folderId: "" };
  for (const set of await loadSets(scope.db, settings)) {
    const own = await keptDirectory(scope.db, set);
    const { recovered, created, restored, folderId } = await ensureWorkDocsStructure(scope, set, null, heldBy(own));
    if (own.length) await holdDocuments(scope.db, { spaceId: set.spaceId, projectId: set.projectId, noteIds: created, sources: own });
    await settlePlaces(scope.db, set.spaceId, set.projectId);
    if (recovered || (set.id !== null && folderId !== set.folderId)) await syncNavigation(scope, { ...set, folderId }, { runId: null, keptTo: heldBy(own) });
    total.created += created.length; total.restored += restored; total.folderId ||= folderId;
  }
  return total;
}

/**
 * What a directory is one person's by, empty when it is everybody's. Its `00` is what tells its name, goal and
 * acceptance: one that stands and is kept to nobody makes it everybody's; else whatever a `00` of it was held for and
 * is not released keeps it, also when that `00`, or every document of it, is long deleted. What its other documents
 * are held for or released from says nothing of it.
 */
async function keptDirectory(db: Queryable, set: WorkDocSet): Promise<OwnSource[]> {
  if (set.id === null) return [];
  const view = await viewOf(db, set);
  if (view.all.some(doc => doc.slot_code === "00" && doc.status === "active" && ownerOf(view, doc) === null)) return [];
  const kept = (await pastSources(db, set.spaceId, set.projectId, set.id)).filter(source => source.slot_code === "00" && !source.released);
  return mergeSources(kept.filter(source => source.owner_user_id === kept[0]!.owner_user_id));
}

/** Its owner releases everything they hold in the Project: with it what was kept of a group no document was ever held in. */
export async function releaseNames(db: Queryable, sets: readonly WorkDocSet[], owner: string): Promise<void> {
  for (const set of sets) {
    const groups = set.groups.map(({ held_by, closing, ...rest }): WorkDocGroup => {
      const { held_by: by, ...grounds } = closing ?? { held_by: undefined };
      return { ...rest, ...(closing ? { closing: by === owner ? grounds as typeof closing : closing } : {}), ...(held_by && held_by !== owner ? { held_by } : {}) };
    });
    if (JSON.stringify(groups) !== JSON.stringify(set.groups)) await saveGroups(db, set, groups);
  }
}
