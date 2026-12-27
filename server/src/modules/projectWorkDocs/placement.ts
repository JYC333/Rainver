import { WORK_DOC_CLOSING_CONDITIONS, type WorkDocEntryKind, type WorkDocGroup } from "@rainver/protocol";
import { projectReaderIds } from "../projects/access.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import {
  CONCLUSION_PLACEHOLDER, CONTINUATION_SECTION, SUMMARY_SECTION, allocateDocument, currentOpenGroup, leadDescription, newDocumentBlocks, nextGroupNumber, readRequestedTitle, slotGroup, slotKind,
  type Allocation, type RequestedTitle,
} from "./method/betterNotesMethod.js";
import { createWorkDocument, documentBasis, documentsReadableByAll, ensureSetFolder, headingLevel, listWorkDocuments, sectionRange, type WorkDocRow } from "./documents.js";
import { heldBy, holdDocuments, unreleasedSources, type OwnSource } from "./documentSources.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { KIND_LABELS, publicContent, publicSource, type WorkDocEntryRow } from "./entries.js";
import { inPlace } from "./places.js";
import { saveGroups, type WorkDocSet } from "./sets.js";
import { syncNavigation } from "./navigation.js";

/** Where a piece of text belongs: an existing document, or a new one described by its wished title and stage. */
export interface PlacementWish {
  noteId: string | null;
  title: string | null;
  /** The title is a person's own name for the document and is kept. */
  byPerson?: boolean;
  /** An existing group the new document supplements, closed or not; null is the current stage. */
  group: number | null;
  stage: "current" | "new" | null;
  positioning: string | null;
  /** When to read a new document and what to take from it. */
  usage?: string | null;
  section: string | null;
}

export interface Destination { noteId: string; section: string }

/**
 * A new group as the organiser reported it, before the server checked it.
 * `advance` closes one group and opens the next, which builds on it; `parallel`
 * opens one that builds on no unfinished group.
 */
export interface GroupChange {
  kind: "advance" | "parallel"; title: string; basis: "process" | "content" | null; mode: "expand" | "summarise" | null; depends_on: number[]; closes: number | null;
  closing: Record<typeof WORK_DOC_CLOSING_CONDITIONS[number], { met: boolean; evidence: string }> | null;
  reason: string; entry_ids: string[]; confidence: number;
}

/** What may show that a new group is due: something decided, concluded or handed over, never a topic's own note. */
const GROUP_EVIDENCE_KINDS: ReadonlySet<WorkDocEntryKind> = new Set(["decision", "conclusion", "continuation", "process"]);

export const DEFAULT_SECTION = "记录";
const defaultPositioning = (word: string) => `记录${word}的事实、依据与结论。`;

/** Where a document outside the groups goes: the retrospectives (91–93) or the global references (03–09). */
type Zone = "retro" | "global" | null;

/** Entries of these kinds have one home whatever their topic. */
const KIND_HOME: Partial<Record<WorkDocEntryKind, { slot: string; section: string }>> = {
  continuation: { slot: "00", section: CONTINUATION_SECTION },
  open_question: { slot: "00", section: CONTINUATION_SECTION },
  lesson: { slot: "90", section: "教训" },
};

/**
 * Decides where organised and confirmed text goes in one set of documents, and
 * makes the document or the group it needs. Numbers, titles and groups are the server's to assign, so
 * no wish is refused: one it cannot follow is corrected. Every write happens in
 * the caller's transaction, which holds the Project's setting row, so a stage
 * switch and the first documents of the new stage commit together or not at all.
 */
export class WorkDocsPlacer {
  private constructor(
    private readonly scope: NoteWriteScope,
    private readonly target: { spaceId: string; projectId: string; runId: string | null },
    readonly readers: readonly string[],
    /** Names a title never just repeats: the Project's, and the directory's own. */
    private readonly parents: readonly string[],
    public set: WorkDocSet,
    public docs: WorkDocRow[],
    public writable: ReadonlySet<string>,
  ) {}
  created = 0;
  /**
   * What everything written here rests on, when the organiser writes: with one person's own content, only documents held
   * for them are written and every new one is; without any (empty), only documents held for nobody. Null: a person
   * named the place, which decides.
   */
  rests: readonly OwnSource[] | null = null;
  /** The documents that rest on one person's own content now. */
  private held: ReadonlySet<string> = new Set();
  /** The group this batch opened, the one that was current before, and what it was opened on. */
  private opened: { number: number; before: number | null; change: GroupChange } | null = null;
  /** A reported change whose evidence has not landed yet, with when each piece of it was said. */
  private pending: { change: GroupChange; evidence: ReadonlyMap<string, string> } | null = null;

  get groups(): readonly WorkDocGroup[] { return this.set.groups; }

  static async open(scope: NoteWriteScope, set: WorkDocSet, runId: string | null): Promise<WorkDocsPlacer> {
    const target = { spaceId: set.spaceId, projectId: set.projectId, runId };
    const name = (await scope.db.query<{ name: string }>(`SELECT name FROM projects WHERE space_id=$1 AND id=$2`, [target.spaceId, target.projectId])).rows[0]?.name;
    const placer = new WorkDocsPlacer(scope, target, await projectReaderIds(scope.db, target.spaceId, target.projectId), [name, set.name].filter((value): value is string => Boolean(value)), set, [], new Set());
    await placer.reload();
    return placer;
  }

  async reload(): Promise<void> {
    this.docs = await listWorkDocuments(this.scope.db, this.target.spaceId, this.target.projectId, this.set.id);
    // Written only where every Project reader still reads the document in full and it carries no Source lineage.
    this.writable = await documentsReadableByAll(this.scope.db, this.target.spaceId, this.docs.map(doc => doc.note_id), this.readers, { agent: true });
    this.held = new Set((await unreleasedSources(this.scope.db, this.target.spaceId, this.docs.map(doc => doc.note_id))).keys());
  }

  active(noteId: string | null): WorkDocRow | undefined {
    return noteId ? this.docs.find(doc => doc.note_id === noteId && doc.status === "active") : undefined;
  }
  /** Whether it speaks for its place in what is written here (`places.ts`). */
  private stands(doc: WorkDocRow): boolean { return inPlace(doc, Boolean(this.rests?.length) && this.held.has(doc.note_id)); }
  /** Whether what is written here may go into this document. One that gave its place away is written only where a person names it. */
  takes(noteId: string): boolean {
    if (!this.writable.has(noteId) || this.rests === null) return this.writable.has(noteId);
    const doc = this.docs.find(item => item.note_id === noteId);
    return this.held.has(noteId) === this.rests.length > 0 && (!doc || this.stands(doc));
  }
  private bySlot(slot: string): WorkDocRow | undefined {
    return this.docs.find(doc => doc.slot_code === slot && doc.status === "active" && this.stands(doc) && this.takes(doc.note_id));
  }
  /** The lead or required document of this number, whoever writes. */
  has(slot: string): boolean { return this.docs.some(doc => doc.slot_code === slot && doc.status === "active" && this.stands(doc)); }

  private async saveGroups(groups: WorkDocGroup[]): Promise<void> {
    this.set = { ...this.set, groups };
    await saveGroups(this.scope.db, this.set, groups);
  }

  private groupTitle(title: string): string {
    return readRequestedTitle(`${title}：${leadDescription(title)}`, "业务", false, this.parents).word;
  }

  /** Opens the next group, which began when `startedAt` was said. Null when no number is left; nothing changes then. */
  private async openGroup(title: string, startedAt: string | null, change: GroupChange | null, evidence: readonly string[] = []): Promise<number | null> {
    const number = nextGroupNumber(this.groups);
    if (number === null) return null;
    const closes = change?.kind === "advance" ? change.closes : null;
    const depends = change ? [...new Set([...change.depends_on, ...(closes === null ? [] : [closes])])].filter(n => this.groups.some(group => group.number === n)).sort((a, b) => a - b) : undefined;
    const at = new Date().toISOString(), own = heldBy(this.rests ?? undefined);
    await this.saveGroups([
      ...this.groups.map(group => group.number !== closes ? group : { ...group, status: "closed" as const, closing: { at, entry_ids: [...evidence], ...(own ? { held_by: own } : {}),
        ...Object.fromEntries(WORK_DOC_CLOSING_CONDITIONS.map(key => [key, change!.closing![key].evidence.trim().slice(0, 400)])) as Record<typeof WORK_DOC_CLOSING_CONDITIONS[number], string> } }),
      { number, title: this.groupTitle(title), status: "open", ...(startedAt ? { started_at: startedAt } : {}), ...(change?.basis ? { basis: change.basis } : {}), ...(change?.mode ? { mode: change.mode } : {}), ...(depends ? { depends_on: depends } : {}), ...(own ? { held_by: own } : {}) },
    ]);
    return number;
  }

  /**
   * Whether this group may be closed as reported: all four conditions are said
   * to hold with what shows each, and the documents bear them out as far as the
   * server can see — it says something, and its lead holds a synthesis with a
   * body, written by now and read by every Project reader. A synthesis the same
   * answer brings is written before this is asked (`consolidation.ts`).
   */
  private mayClose(number: number | null, change: GroupChange): boolean {
    if (!this.groups.some(group => group.number === number && group.status === "open")) return false;
    if (!change.closing || WORK_DOC_CLOSING_CONDITIONS.some(key => !change.closing![key].met || change.closing![key].evidence.trim().length < 4)) return false;
    const own = this.docs.filter(doc => doc.status === "active" && doc.group_number === number);
    const ready = own.some(lead => {
      if (lead.slot_code !== `${number}0` || !this.stands(lead) || !this.writable.has(lead.note_id) || (this.held.has(lead.note_id) && !this.rests?.length)) return false;
      const content = (lead.content_json.content as Array<Record<string, unknown>> | undefined) ?? [], range = sectionRange(content, SUMMARY_SECTION);
      return Boolean(range && content.slice(range.start, range.end).some(block => headingLevel(block) === null && pmBlockText(block).trim() && pmBlockText(block) !== CONCLUSION_PLACEHOLDER));
    });
    return ready && own.some(doc => documentBasis(doc) !== null);
  }

  /** The group a reported change would close. */
  closedBy(change: Pick<GroupChange, "kind" | "closes">): number | null {
    return change.kind === "advance" && this.groups.length ? change.closes ?? currentOpenGroup(this.groups) : null;
  }

  /**
   * Holds a reported new group that rests on the Project's own live facts: said
   * with confidence and a reason, named like no group there is, resting on at
   * least one entry of this batch that was captured live (or confirmed by a
   * person), of a kind that settles something and said after the group it
   * closes began. Time, the number of documents, another topic, full numbers or
   * history being filled in open nothing. An `advance` also needs all four
   * closing conditions (`mayClose`); a `parallel` one may build only on groups
   * already closed. Nothing is written yet: the change happens where its
   * evidence lands (`enterGroup`), and never when it does not.
   */
  async considerGroupChange(change: GroupChange | null, entries: ReadonlyMap<string, WorkDocEntryRow>, threshold: number): Promise<void> {
    if (!change || change.confidence < threshold || !change.title || !change.reason || nextGroupNumber(this.groups) === null) return;
    if (this.groups.some(group => group.title === this.groupTitle(change.title))) return;
    const isOpen = (number: number) => this.groups.some(group => group.number === number && group.status === "open");
    const first = !this.groups.length;
    const closes = this.closedBy(change);
    if (!first && change.kind === "advance" && !this.mayClose(closes, change)) return;
    if (change.kind === "parallel" && change.depends_on.some(isOpen)) return;
    const upstream = this.groups.find(group => group.number === closes);
    const began = !upstream ? null : upstream.started_at ?? (await this.scope.db.query<{ at: Date | null }>(
      `SELECT COALESCE(min(e.source_occurred_at) FILTER (WHERE e.source_kind <> 'backfill'), min(d.created_at)) AS at
         FROM project_work_doc_documents d LEFT JOIN project_work_doc_entries e ON e.space_id=d.space_id AND e.applied_note_id=d.note_id AND e.status='applied'
        WHERE d.space_id=$1 AND d.project_id=$2 AND d.group_number=$3 AND d.collection_id IS NOT DISTINCT FROM $4`, [this.target.spaceId, this.target.projectId, upstream.number, this.set.id],
    )).rows[0]?.at ?? null;
    const evidence = change.entry_ids.map(id => entries.get(id)).filter((entry): entry is WorkDocEntryRow => Boolean(entry))
      .filter(entry => entry.source_kind !== "backfill" && GROUP_EVIDENCE_KINDS.has(entry.kind) && (!began || Date.parse(publicSource(entry).occurred_at) > new Date(began).getTime()));
    if (evidence.length) this.pending = { change: { ...change, closes }, evidence: new Map(evidence.map(entry => [entry.id, publicSource(entry).occurred_at])) };
  }

  /** Whether any of these entries is evidence of a new group this batch reported and has not opened yet. */
  isGroupEvidence(entries: readonly WorkDocEntryRow[]): boolean {
    return Boolean(this.pending) && entries.some(entry => this.pending!.evidence.has(entry.id));
  }

  /** Text for a group that already ended says nothing about a new one. */
  inClosedGroup(noteId: string | null, group: number | null = null): boolean {
    const number = this.active(noteId)?.group_number ?? group;
    return this.groups.some(item => item.number === number && item.status === "closed");
  }

  /** Makes the held change, once, because these entries are being written now. */
  async enterGroup(entries: readonly WorkDocEntryRow[]): Promise<void> {
    if (!this.pending || !this.isGroupEvidence(entries)) return;
    const { change, evidence } = this.pending;
    this.pending = null;
    const before = currentOpenGroup(this.groups);
    const landed = entries.filter(entry => evidence.has(entry.id));
    const said = landed.map(entry => evidence.get(entry.id)!).sort();
    const number = await this.openGroup(change.title, said[0] ?? null, change, landed.map(entry => entry.id));
    if (number !== null) this.opened = { number, before, change: { ...change, entry_ids: landed.map(entry => entry.id) } };
  }

  /** The group this batch opened, with the evidence it was opened on. */
  get groupChange(): (GroupChange & { number: number }) | null { return this.opened && { ...this.opened.change, number: this.opened.number }; }

  /** The group a new document joins. `open`: the caller may write; otherwise only proposes. */
  private async groupFor(wish: PlacementWish, title: RequestedTitle, entries: readonly WorkDocEntryRow[], open: boolean): Promise<number | null> {
    const known = (number: number | null) => number !== null && this.groups.some(group => group.number === number);
    if (known(wish.group)) return wish.group;
    if (wish.stage === "new" && this.opened) return this.opened.number;
    const hinted = title.slot ? slotGroup(title.slot) : null;
    if (known(hinted)) return hinted;
    // While this batch opens a group, a document not meant for it goes to the one that was current.
    if (this.opened && wish.stage === "current" && this.opened.before !== null) return this.opened.before;
    const current = currentOpenGroup(this.groups);
    if (current !== null) return current;
    // Nothing is open: a person closed the last group (or none began). New work begins the next one; history only supplements.
    const last = this.groups.at(-1)?.number ?? null;
    if (last !== null && entries.length > 0 && entries.every(entry => entry.source_kind === "backfill")) return last;
    if (!open) return nextGroupNumber(this.groups) ?? last;
    return await this.openGroup(title.word, entries.filter(entry => entry.source_kind !== "backfill").map(entry => publicSource(entry).occurred_at).sort()[0] ?? null, null) ?? last;
  }

  private allocate(title: RequestedTitle, group: number | null, zone: Zone): Allocation<WorkDocRow> {
    return allocateDocument(title, { existing: this.docs.filter(doc => this.stands(doc)), usable: doc => this.takes(doc.note_id), group, ...(zone && { zone }) });
  }

  private wished(wish: PlacementWish, entries: readonly WorkDocEntryRow[]): { title: RequestedTitle; fixed: WorkDocRow | undefined; zone: Zone } {
    const topic = entries.map(entry => publicContent(entry).topic).find(value => value) ?? null;
    const title = readRequestedTitle(wish.title ?? topic, topic ?? KIND_LABELS[entries[0]?.kind ?? "conclusion"], wish.byPerson, this.parents);
    const kind = title.slot ? slotKind(title.slot) : null;
    return { title, fixed: kind === "top" || kind === "background" || kind === "boundary" || kind === "global_retro" ? this.bySlot(title.slot!) : undefined, zone: kind === "retro" || kind === "global" ? kind : null };
  }

  /** Whether these entries have one home whatever is said of them: nothing about it is a guess. */
  hasHome(entries: readonly WorkDocEntryRow[]): boolean {
    return entries.length > 0 && entries.every(entry => { const home = KIND_HOME[entry.kind]; return Boolean(home && this.bySlot(home.slot)); });
  }

  /** Where the entries' own kind and topic put them when nobody named a usable place. */
  private natural(entries: readonly WorkDocEntryRow[]): PlacementWish {
    const home = entries.length ? KIND_HOME[entries[0]!.kind] : undefined;
    const doc = home && entries.every(entry => KIND_HOME[entry.kind]?.slot === home.slot) ? this.bySlot(home.slot) : undefined;
    const base: PlacementWish = { noteId: null, title: null, group: null, stage: null, positioning: null, section: null };
    if (doc) return { ...base, noteId: doc.note_id, section: home!.section };
    const topic = entries.map(entry => publicContent(entry).topic).find(value => value);
    if (topic) return { ...base, title: topic };
    const lead = this.bySlot(`${currentOpenGroup(this.groups) ?? this.groups.at(-1)?.number ?? ""}0`);
    const fallback = lead ?? this.bySlot("01");
    return { ...base, noteId: fallback?.note_id ?? null, section: fallback && fallback === lead ? DEFAULT_SECTION : "背景" };
  }

  private complete(wish: PlacementWish, entries: readonly WorkDocEntryRow[]): PlacementWish {
    if (wish.noteId && this.active(wish.noteId) && this.takes(wish.noteId)) return wish;
    return wish.title ? { ...wish, noteId: null } : this.natural(entries);
  }

  /** What confirming this wish would do now, for a person to compare: the document, or the title a new one would get. */
  async propose(wish: PlacementWish, entries: readonly WorkDocEntryRow[]): Promise<{ note_id: string | null; new_title: string | null; group: number | null; section: string }> {
    const complete = this.complete(wish, entries);
    const section = complete.section ?? DEFAULT_SECTION;
    if (complete.noteId) return { note_id: complete.noteId, new_title: null, group: this.active(complete.noteId)?.group_number ?? null, section };
    const { title, fixed, zone } = this.wished(complete, entries);
    if (fixed) return { note_id: fixed.note_id, new_title: null, group: null, section };
    const group = zone ? null : await this.groupFor(complete, title, entries, false);
    const place = this.allocate(title, group, zone);
    return place.kind === "existing" ? { note_id: place.doc.note_id, new_title: null, group, section } : { note_id: null, new_title: place.title.normalized, group, section };
  }

  /** The document this wish means, created with its group when it does not exist yet. */
  async place(wish: PlacementWish, entries: readonly WorkDocEntryRow[]): Promise<Destination> {
    const complete = this.complete(wish, entries);
    const section = complete.section ?? DEFAULT_SECTION;
    if (complete.noteId) return { noteId: complete.noteId, section };
    const { title, fixed, zone } = this.wished(complete, entries);
    if (fixed) return { noteId: fixed.note_id, section };
    const group = zone ? null : await this.groupFor(complete, title, entries, true);
    const place = this.allocate(title, group, zone);
    if (place.kind === "existing") return { noteId: place.doc.note_id, section };
    const { spaceId, projectId, runId } = this.target;
    const doc = await createWorkDocument(this.scope, {
      spaceId, projectId, collectionId: this.set.id, folderId: await ensureSetFolder(this.scope.db, this.set), title: place.title.normalized,
      slotCode: place.title.slot, groupNumber: group, blocks: newDocumentBlocks(place.title, complete.positioning ?? defaultPositioning(place.title.shortWord), complete.usage), runId,
    });
    this.created++;
    await holdDocuments(this.scope.db, { spaceId, projectId, noteIds: [doc.id], sources: this.rests ?? [] });
    await this.reload();
    return { noteId: doc.id, section };
  }

  /** Brings 00's goal, index and group map and the leads' tables and guides up to date with what was written. */
  async finish(): Promise<void> {
    this.set = { ...this.set, folderId: await ensureSetFolder(this.scope.db, this.set) };
    await syncNavigation(this.scope, this.set, { runId: this.target.runId, ensureLeads: true });
  }
}
