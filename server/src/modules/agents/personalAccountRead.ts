import {
  PERSONAL_ACCOUNT_READ_ACTION,
  PersonalAccountReadRequestSchema,
  ROOM_CONVERSATION_PROJECTION,
  ROOM_MESSAGE_PROJECTION,
  type PersonalAccountModelDelivery,
  type PersonalAccountContinuedModelPage,
  type PersonalAccountReadDisplay,
  type PersonalAccountReadRequest,
  type PersonalAccountReadResult,
  type SystemActionId,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { resolveAgentActorId } from "../../db/actorResolver.js";
import { dbPool, HttpError, isUniqueViolation, SnapshotFenceMissed, withQueryableTransaction, withRepeatableRead, type Queryable } from "../routeUtils/common.js";
import { PgRunRepository, type AgentRunRecord } from "../runs/repository.js";
import { DELIVERED_TASK_EVENTS, INTERNAL_RUN_EVENT_METADATA } from "../runs/internalEventMetadata.js";
import { runToolRequest } from "../runs/runToolRequest.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { readAccount } from "../systemActions/moduleReads.js";
import { readPersonalTasks } from "../notifications/wechatNavigation.js";
import { readPersonalNotificationRecords } from "../notifications/operationalAlerts.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { pinReaderAuthority, type ReaderAuthority } from "../access/readerAuthority.js";
import { recordAgentDataRead } from "../contentAccess/agentReads.js";
import { isPersonalAssistantWebRun, lockPersonalAssistant } from "./personalAssistant.js";
import { TASK_INQUIRY_LINK_BESIDE_READS, TASK_INQUIRY_LINK_CARRYING_READS } from "../inquiry/taskLinkReleaseGate.js";
import { entryDelivery, fitted, personalAlertDelivery, selectorWithheld, type Delivery, type SourceGate } from "./personalAccountDelivery.js";
import { MODEL_PAGE_TOKEN_QUERY } from "./personalModelPageToken.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";
import { recordScopedNotes } from "./scopedNoteContext.js";
import { conversationNoteInputs, lockNoteAudienceRows, noteAudience, noteSelector, scopedNoteProof } from "./conversationNotes.js";
import { notesSearchDelivery, notesSearchScope } from "./personalNotesSearch.js";
import {
  ACTIVITY_PROJECTION, NOTE_BODY_PROJECTION, NOTE_BODY_READS, NOTIFICATIONS_PROJECTION, READER_ANNOTATION_PROJECTION, READER_BODY_PROJECTION, READER_DISCUSSION_PROJECTION, READER_POSITION_PROJECTION, REVIEW_SUMMARY_PROJECTION, SOURCE_LINK_PROJECTION, RESEARCH_CARRYING_READS, RESEARCH_INPUT_PROJECTION, TASK_EVALUATION_PROJECTION, TASK_EVENT_LINK_PROJECTION, TASK_GATE_PROJECTION, TASK_GATED_READS, TASK_INQUIRY_LINK_PROJECTION, TASK_WORK_PROJECTION, launchDestinationFor, personalSourceRelease, recordedLaunchRun, type SourceDependencies, type SourceDependencyCollector,
} from "./personalSourceRelease.js";
import type { RetrievalEgressDestination } from "../retrieval/egress/egressPolicy.js";
import { ACCOUNT_SCAN_PROJECTION, ACCOUNT_SCAN_PROJECTION_KEY, NOTES_SEARCH_PROJECTION, NOTES_SEARCH_PROJECTION_KEY, NOTES_SEARCH_WITHHOLDING, NOTES_SEARCH_WITHHOLDING_KEY, personalAssistantLockKey, recordModelContextSources, ROW_HINT_PROJECTION, ROW_HINT_PROJECTION_KEY, ROW_PASSAGE_READS } from "./personalModelSources.js";
import { egressSettingsFence, lockSourceSpaces, sourceVerdict, type SourceVerdict } from "./sourceSpaceEgress.js";
import { recordRunContentEgress } from "../crossSpaceRetrieval/requestService.js";
import { egressGroup } from "../crossSpaceRetrieval/egressNotificationPointers.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { modelBodyRows, type DeliveredSourceGate, type ReadPointer } from "../systemActions/personReadEntry.js";
import { personReads } from "../systemActions/personReads.js";
import { withProviderRouteHold } from "../providers/routeHold.js";
import {
  admittedSelection, displayAccountSelection, publicAccountSelection, receiptSelectorKey, selectorKeyer, selectorRedacted, type SelectorKeyer,
} from "./personalAccountSelector.js";

/**
 * Receipt keys saying a recording read's record exists for this card
 * (`PersonReadEntry.recordsReads`): `READ_RECORDED` when the launch's own read
 * succeeded and recorded it, `DISPLAY_RECORDED` when a later display of the
 * card was its first successful one and recorded it then.
 */
const READ_RECORDED = "read_recorded";

/** How many snapshots one account read may open (`withRepeatableRead`'s attempts). */
const ACCOUNT_READ_ATTEMPTS = 4;
/** An attempt whose model-read preparation did not hold what its snapshot shows: run again, prepared anew. */
class PreparationUnsettled extends Error {}
const DISPLAY_RECORDED = "display_read_recorded";

/**
 * Receipt keys of a read that records each row it serves (`PersonReadEntry.recordsRowReads`): the rows a launch's own
 * read recorded (`READ_RECORDED_ROWS`) and those a later display of the card recorded (`DISPLAY_RECORDED_ROWS`). They
 * name objects, so they stay internal audit: a Run's trace never serves them (`INTERNAL_RUN_EVENT_METADATA`).
 */
const [READ_RECORDED_ROWS, DISPLAY_RECORDED_ROWS, SELECTOR_KEY, NOTES_SEARCH_SPACES, MODEL_SPACES] = INTERNAL_RUN_EVENT_METADATA;
/** A Notes search receipt's count of the open Spaces it left past its bound (`NotesSearchCoverage.notSearched`): the card's alone. */
const NOTES_SEARCH_NOT_SEARCHED = "notes_search_not_searched";

// Older Relations sub-resource receipts marked even a summary-level read as recorded.
const FULL_READ_RECORDED = "full_read_recorded";
const DISPLAY_FULL_READ_RECORDED = "display_full_read_recorded";
const requiresFullReadReceipt = (read: PersonalAccountReadRequest) =>
  read.kind === "entry" && (read.read === "relations.identities" || read.read === "relations.notes");

type ReceiptRecord = Partial<Record<
  typeof READ_RECORDED | typeof DISPLAY_RECORDED | typeof FULL_READ_RECORDED | typeof DISPLAY_FULL_READ_RECORDED
  | typeof READ_RECORDED_ROWS | typeof DISPLAY_RECORDED_ROWS | "model_delivery", unknown
>>;
const RECEIPT_RECORD_SQL = `jsonb_build_object(${[
  READ_RECORDED, DISPLAY_RECORDED, FULL_READ_RECORDED, DISPLAY_FULL_READ_RECORDED, READ_RECORDED_ROWS, DISPLAY_RECORDED_ROWS, "model_delivery",
].map(key => `'${key}',e.metadata_json->'${key}'`).join(",")})`;

/**
 * Whether a receipt of a recording read says its read is recorded. A receipt
 * written before `READ_RECORDED` existed has no such key: its launch's read
 * recorded itself whenever it succeeded. A refusal was always receipted as a
 * complete delivery of nothing (`delivered`, count 0, withheld 0), so an
 * object read (`recordsReads: true`) receipted otherwise succeeded. A read
 * whose record depends on its body (`memory.versions` records only a shown
 * version) succeeded with rows only when the receipt counts rows; a receipt
 * that was withheld whole cannot say, so it is left unrecorded and its first
 * successful display records it — at most once more, never not at all.
 */
function receiptRecorded(read: PersonalAccountReadRequest, receipt: ReceiptRecord): boolean {
  if (requiresFullReadReceipt(read)) {
    return receipt.full_read_recorded === true || receipt.display_full_read_recorded === true;
  }
  if (receipt.read_recorded === true || receipt.display_read_recorded === true) return true;
  if (receipt.read_recorded !== undefined && receipt.read_recorded !== null) return false;
  if (read.kind !== "entry") return false;
  const delivery = receipt.model_delivery as { delivered?: unknown; count?: unknown; withheld?: unknown } | null | undefined;
  if (!delivery) return false;
  const rows = typeof delivery.count === "number" && delivery.count > 0 || typeof delivery.withheld === "number" && delivery.withheld > 0;
  return personReads()[read.read].recordsReads === true ? delivery.delivered === false || rows : delivery.delivered === true && rows;
}

/**
 * The work events a Task history's delivered model page gave, by id (`DELIVERED_TASK_EVENTS`), or null when one of its
 * rows names none (the receipt then keeps no list, and a notice of it is read back as an earlier build's). A refusal
 * gave none.
 */
function deliveredEventIds(result: unknown): string[] | null {
  const read = result && typeof result === "object" ? result as { result?: unknown; error?: unknown } : null;
  if (!read || read.error !== undefined) return [];
  const rows = modelBodyRows(read.result) ?? [];
  const ids = rows.map(row => (row as { id?: unknown } | null)?.id);
  return ids.every((id): id is string => typeof id === "string" && !!id) ? ids : null;
}

/** Whether `request` names an entry read that records each row it serves (`recordsRowReads`). */
const recordsRows = (request: PersonalAccountReadRequest) => request.kind === "entry" && !!personReads()[request.read].recordsRowReads;

/** The rows a successful read of an entry that records each row recorded, or would record were it not a redisplay. */
function rowsOf(result: PersonalAccountReadResult): string[] {
  if (result.kind !== "entry" || "error" in result) return [];
  return personReads()[result.read].recordsRowReads?.(result.result) ?? [];
}

/**
 * The rows a card's receipts say are recorded. A receipt written before rows were kept names none: its first display
 * that serves a row records it — at most once more, never not at all.
 */
function receiptRows(receipts: readonly ReceiptRecord[]): Set<string> {
  return new Set(receipts.flatMap(receipt => [receipt.read_recorded_rows, receipt.display_read_recorded_rows])
    .flatMap(rows => Array.isArray(rows) ? rows.filter((id): id is string => typeof id === "string") : []));
}

/** Whether `result` is a successful read of an entry that records each read. */
function recordedRead(result: PersonalAccountReadResult): boolean {
  if (result.kind !== "entry" || "error" in result) return false;
  const records = personReads()[result.read].recordsReads;
  return records === true || (typeof records === "function" && records(result.result));
}

/**
 * What of an account result may return to the launch. The read itself covers
 * everything the person can see; only the model channel is narrowed, by the
 * trusted source Space of each row (`sourceVerdict`): any Space the person is
 * an active member of — Personal, Team or Household — under that Space's own
 * model egress setting, judged live. Other rows stay on the person's card.
 * A Space-scoped refusal carries no row but still follows the Space gate.
 */
export async function modelDelivery(
  tx: Queryable, run: AgentRunRecord, userId: string, result: PersonalAccountReadResult, notify: Map<string, boolean>,
  sources: SourceDependencyCollector, destinationFor: (spaceId: string) => Promise<RetrievalEgressDestination | null>,
  config: ServerConfig,
  noteCandidates?: (ids: string[]) => Promise<Set<string>>,
): Promise<Delivery> {
  // Neither carries a row: `count` stays zero, so no read is logged and the Session keeps WeChat.
  if (result.kind === "catalog") return { delivered: true, result, count: 0, withheld: 0, sources: new Map() };
  const personal = run.space_id;
  const verdicts = new Map<string, SourceVerdict>();
  const gate: SourceGate = async spaceIds => {
    for (const id of [...spaceIds].sort()) {
      if (verdicts.has(id)) continue;
      const { verdict, notify: notifies } = await sourceVerdict(tx, userId, personal, id);
      verdicts.set(id, verdict);
      notify.set(id, notifies);
    }
    return new Map(spaceIds.map(id => [id, verdicts.get(id) ?? null]));
  };
  const summary = async <Item,>(items: Item[], spaceOf: (item: Item) => string, pointerOf: (item: Item) => ReadPointer) => {
    const gates = await gate([...new Set(items.map(spaceOf))]);
    const released = items.filter(item => gates.get(spaceOf(item)) === null);
    const sources = new Map<string, ReadPointer[]>();
    for (const item of released) sources.set(spaceOf(item), [...sources.get(spaceOf(item)) ?? [], pointerOf(item)]);
    // The reason of the Spaces whose rows were actually withheld.
    const reason = items.map(item => gates.get(spaceOf(item))).find(value => !!value) ?? undefined;
    return { released, sources, withheld: items.length - released.length, reason };
  };
  switch (result.kind) {
    case "entry":
      return entryDelivery(tx, userId, result, gate, personalSourceRelease(tx, run, userId, sources, destinationFor, config), config, personal, { noteCandidates });
    case "notes_search": {
      // Each searched Space as its own Notes read, under one release, so a Note judged once is not walked again; the
      // search's size is judged on its whole batch (`unsized`).
      const release = personalSourceRelease(tx, run, userId, sources, destinationFor, config);
      return notesSearchDelivery(result, gate, entry => entryDelivery(tx, userId, entry, gate, release, config, personal, { unsized: true }));
    }
    // The Spaces and Projects whose rows may not reach the model are not told of (`untold`): its result reads as the
    // sources it may receive, and their count and reason stay on the receipt for the person's card.
    case "projects": {
      const { released, sources, withheld, reason } = await summary(result.items, item => item.space_id, item => ({ resource_type: "project", id: item.id }));
      return fitted({ delivered: true, result: { ...result, items: released }, count: released.length, withheld, sources, ...(withheld > 0 && { withheldReason: reason, untold: withheld }) });
    }
    case "spaces": {
      const { released, sources, withheld, reason } = await summary(result.items, item => item.id, item => ({ resource_type: "space", id: item.id }));
      return fitted({ delivered: true, result: { ...result, items: released }, count: released.length, withheld, sources, ...(withheld > 0 && { withheldReason: reason, untold: withheld }) });
    }
    case "tasks": {
      // The model reads its own summary of the Personal Space alone, confined before it is matched, ordered and cut
      // (`readPersonalTasks`), each row naming that Space by id. The rows of other Spaces on the person's card (by their
      // own `space_id`) are neither given nor told of (`untold`): a Team's Tasks are that Team's own `tasks.list`,
      // released row by row.
      const gates = await gate([personal]);
      if (gates.get(personal)) return { delivered: false, reason: gates.get(personal)! };
      const items = await readPersonalTasks(tx, userId, result.query ?? "", personal);
      if (items.some(item => item.space_id !== personal)) return { delivered: false, reason: "unverifiable_source" };
      const elsewhere = result.items.filter(item => item.space_id !== personal).length;
      // The rows have no id of their own: the pointer is the person's account summary that was read. An empty summary
      // (no Personal Project matches, or only another Space's do) gave the model no account content: no source, so
      // nothing is logged and the Session keeps WeChat, as an empty projects summary does.
      return fitted({
        delivered: true, result: { ...result, items }, count: items.length, withheld: elsewhere,
        sources: new Map(items.length ? [[personal, [{ resource_type: "account_tasks", id: userId }]]] : []),
        ...(elsewhere > 0 && { withheldReason: "outside_personal_space", untold: elsewhere }),
      });
    }
    case "notifications": {
      // As tasks: the model reads its own summary of the Personal Space alone, confined before it is ordered and cut
      // (`readPersonalNotificationRecords`), each row naming that Space by id; other Spaces' rows on the person's card (by
      // their own `space_id`) are neither given nor told of (`untold`).
      const gates = await gate([personal]);
      if (gates.get(personal)) return { delivered: false, reason: gates.get(personal)! };
      const records = await readPersonalNotificationRecords(tx, userId, personal);
      if (records.some(item => item.space_id !== personal)) return { delivered: false, reason: "unverifiable_source" };
      const elsewhere = result.items.filter(item => item.space_id !== personal).length;
      // Each alert is an Activity record, judged by its id as the formal Activity read judges it — its own gate and the
      // Source lineage of the Run that wrote it — and given with its dependencies recorded (`personalAlertDelivery`).
      // One withheld so is counted for the card and never told, as another Space's is: an empty result tells nothing.
      const alerts = await personalAlertDelivery(tx, userId, personal, records, personalSourceRelease(tx, run, userId, sources, destinationFor, config));
      if (!alerts) return { delivered: false, reason: "unverifiable_source" };
      const withheld = elsewhere + alerts.withheld;
      const withheldReason = elsewhere > 0 && alerts.withheld > 0 ? "outside_personal_space_and_source"
        : elsewhere > 0 ? "outside_personal_space" : alerts.reason;
      // The rows carry no id: the read log's pointer is the person's account summary that was read. An empty summary
      // (nothing given) has no source, as above.
      return fitted({
        delivered: true, result: { ...result, items: alerts.released }, count: alerts.released.length, withheld,
        sources: new Map(alerts.released.length ? [[personal, [{ resource_type: "account_notifications", id: userId }]]] : []),
        ...(withheld > 0 && { withheldReason, untold: withheld }),
      });
    }
    case "settings":
    case "reader_appearance":
    case "wechat_connector": {
      // The person's own user settings (their WeChat connection's status among them), of no Space: released only under
      // their Personal Space's model egress, as the account's settings (`account_settings`, the person's id), never
      // attributed to a Space's object.
      const gates = await gate([personal]);
      if (gates.get(personal)) return { delivered: false, reason: gates.get(personal)! };
      return fitted({ delivered: true, result, count: 1, withheld: 0, sources: new Map([[personal, [{ resource_type: "account_settings", id: userId }]]]) });
    }
  }
}

/** The pointers whose content a released row gave: never one it names by reference alone (`referenceOnly`). */
const carried = (pointers: readonly ReadPointer[]) => pointers.filter(pointer => pointer.contentRead !== false);

/** Pointers by canonical type, each once. */

function byType(pointers: readonly ReadPointer[]): Map<string, string[]> {
  const types = new Map<string, Set<string>>();
  for (const { resource_type: type, id } of pointers) types.set(type, (types.get(type) ?? new Set()).add(id));
  return new Map([...types].sort(([a], [b]) => a.localeCompare(b)).map(([type, ids]) => [type, [...ids].sort()]));
}

/** The account reads whose rows are Activity records (`activity/personReads.ts`). */
const ACTIVITY_READS: ReadonlySet<string> = new Set(["activity.list", "activity.get"]);

/**
 * The attempt number of this launch while it may still read for its model, else null: the Run running, a manual
 * top-level Web Assistant Run, its latest attempt this very launch, running and not asked to stop, and the call not
 * aborted. With `lock`, inside the read's
 * snapshot, the Run and the attempt are held `FOR SHARE` (a stop committed after the snapshot fails it with 40001);
 * without, the same judgement on the pool, before any work prepared outside the transaction.
 */
export async function launchReads(
  db: Queryable, run: AgentRunRecord, caller: { launchId?: string | null; signal?: AbortSignal }, lock: boolean, notesOnly = false,
): Promise<number | null> {
  const share = lock ? " FOR SHARE" : "";
  // Later Room recipients have a parent. Inherit only an attended root in
  // this exact conversation. Personal reads never inherit across Runs.
  const child = notesOnly && run.project_id && run.session_id && run.parent_run_id;
  if (child) {
    const root = await effectiveRunTrigger(db, run);
    if (root.origin !== 'manual' || root.continuationHops || root.instructedByUserId !== run.instructed_by_user_id ||
        !(await db.query(`SELECT 1 FROM runs r JOIN sessions s ON s.space_id=r.space_id AND s.id=r.session_id
          WHERE r.id=$1 AND r.space_id=$2 AND r.project_id=$3 AND r.session_id=$4 AND s.room_id IS NOT NULL${share}`,
          [root.rootRunId,run.space_id,run.project_id,run.session_id])).rows.length) return null;
  }
  const active = await db.query(
    `SELECT id FROM runs WHERE space_id=$1 AND id=$2 AND status='running'
       ${child ? '' : "AND trigger_origin='manual' AND parent_run_id IS NULL"}${share}`,
    [run.space_id, run.id],
  );
  const { rows: [attempt] } = await db.query<{
    attempt_number: number; launch_id: string | null; status: string; cancel_requested_at: Date | null;
  }>(
    `SELECT attempt_number,launch_id,status,cancel_requested_at FROM run_attempts
      WHERE space_id=$1 AND run_id=$2 ORDER BY attempt_number DESC LIMIT 1${share}`,
    [run.space_id, run.id],
  );
  return active.rows.length && attempt && attempt.launch_id === caller.launchId && attempt.status === "running"
    && !attempt.cancel_requested_at && (notesOnly || await isPersonalAssistantWebRun(db, run)) && !caller.signal?.aborted ? attempt.attempt_number : null;
}

export function registerPersonalAccountReadExecutor(
  executors: Map<SystemActionId, SystemActionExecutor>,
  config: ServerConfig,
  run: AgentRunRecord,
): void {
  for (const tool of [PERSONAL_ACCOUNT_READ_ACTION, "conversation.notes.read"] as const) executors.set(tool, async (rawInput, context) => {
    const notesOnly = tool === "conversation.notes.read";
    // The selector as it is read, keyed and kept: a param its route does not name is dropped, a credential-shaped
    // query name refused (`admittedSelection`), so no name the caller made up reaches the receipt, card or model.
    const input = admittedSelection(PersonalAccountReadRequestSchema.parse(notesOnly ? noteSelector(run, rawInput) : rawInput));
    const caller = runToolRequest();
    const userId = run.instructed_by_user_id;
    if (!userId || !caller?.launchId || caller.signal?.aborted) {
      throw new HttpError(403, "Account queries require an active Web Assistant launch.");
    }

    // The read runs as the instructing person inside the launch's own
    // transaction, so a revocation or stop committed before it is seen. The
    // browser card re-resolves the persisted selector at display time.
    // One REPEATABLE READ snapshot, opened only once the person's Assistant
    // lock is held (`withRepeatableRead`): the launch, Space and Source locks,
    // the rows, page and `total`, the lineage judged on them and the receipt
    // see one state, in the transaction that holds the locks. A locked row
    // changed after the snapshot (a revocation, a stop) fails it with 40001,
    // and the whole read runs again on a fresh snapshot.
    // A Space's egress switch changes no row the read locks, so its fence is
    // held from before the snapshot (`fences`): every Space the person can
    // read, listed on the connection first. A switch commits before the
    // snapshot or after the release, never unseen in between.
    const launchId = caller.launchId;
    // An entry the model reads by its own page alone judges its selector first (`modelSelector`): a refusal reads
    // nothing — no snapshot, lock or row — and leaves no receipt.
    if (input.kind === "entry") personReads()[input.read].modelSelector?.({ params: { ...input.params }, query: { ...input.query } });
    const keyOf = await selectorKeyer(config);
    const selectorKey = keyOf(input);
    // Work an entry's model read needs that no transaction may hold (a Reader body kept in a file, read and sealed:
    // `prepareModelRead`), done before each attempt's snapshot on that attempt's own connection (`beforeAttempt`: no
    // transaction open on it, holding only the person's Assistant lock — never a second connection of the pool) — in
    // the Space the selector reads (the Personal Space or any other the person is an active member of), never for a
    // selector withheld whatever it holds, and only while this launch may still read (`launchReads`, unlocked), that
    // Space still has the person as an active member and its model egress on (`sourceVerdict`, unlocked) and the row
    // the entry would read there is released to this launch's model (`released`: its pointers and Source gates, as the
    // release judges a row of that Space): a stopped launch is refused here as in the snapshot, and a Space, Source or
    // body version closed to this model reads no file (its rows are withheld in the snapshot whatever was prepared). It
    // gates nothing: the read judges every gate again inside the snapshot and uses only what was sealed.
    // Prepared again before every attempt: an attempt run again after a body pointer moved or a serialization failure
    // reads the files its own snapshot names, never an earlier attempt's sealed ones; an attempt whose preparation was
    // skipped by a gate its snapshot finds open, or whose body pointer moved since it was prepared, is run again
    // (`PreparationUnsettled`) while attempts remain, and only the last withholds it.
    const preparedSpace = input.kind === "entry" ? input.space_id ?? null : null;
    const preparing = input.kind === "entry" && preparedSpace && !selectorWithheld(input, run.space_id)
      ? personReads()[input.read].prepareModelRead : undefined;
    let prepared: unknown;
    let preparation: "prepared" | "skipped" | undefined;
    const prepare = input.kind === "entry" && preparing && preparedSpace ? async (_attempt: number, conn: Queryable) => {
      prepared = undefined;
      preparation = undefined;
      if (await launchReads(conn, run, caller, false) === null) throw new HttpError(403, "The account query launch is no longer authorized.");
      if ((await sourceVerdict(conn, userId, run.space_id, preparedSpace, false)).verdict !== null) { preparation = "skipped"; return; }
      const recorded = await recordedLaunchRun(conn, run.space_id, run.id);
      if (!recorded) throw new HttpError(403, "The account query launch is no longer authorized.");
      const destination = launchDestinationFor(conn, recorded, { launchId, providerId: recorded.model_provider_id });
      // Skipped by a gate (not merely nothing to prepare): only that is worth another attempt once its snapshot finds it open.
      let gated = false;
      // Judged as the delivery's release judges a row (`personalSourceRelease`, screening: no collection), on this
      // connection with no transaction open, so no lock it takes outlives its statement.
      const release = personalSourceRelease(conn, run, userId, undefined, destination, config);
      const released = async (pointers: readonly ReadPointer[], gates?: readonly DeliveredSourceGate[]) => {
        const [verdict] = await release([{ space: preparedSpace, pointers: [...pointers], gates: gates ?? [] }]);
        if (verdict !== null) gated = true;
        return verdict === null;
      };
      prepared = await preparing(conn, config, { spaceId: preparedSpace, userId },
        { params: { ...input.params }, query: { ...input.query }, model: true }, { released });
      // A preparation a gate cut short — none at all, or a body version whose file it never read — is worth another
      // attempt once its snapshot finds that gate open.
      preparation = gated ? "skipped" : prepared !== undefined ? "prepared" : undefined;
    } : undefined;
    const delivery = await withRepeatableRead(dbPool(config), async (tx, attempt, fenced) => {
      await lockPersonalAssistant(tx, userId);
      if (notesOnly) await lockNoteAudienceRows(tx, run);
      await tx.query("SELECT id FROM users WHERE id=$1 FOR SHARE", [userId]);
      const readable = (await listReadableSpaces(tx, userId)).map(space => space.id);
      // A Space joined after the fences were listed needs a fresh fenced snapshot.
      for (const id of readable) if (!fenced.has(egressSettingsFence(id))) throw new SnapshotFenceMissed(egressSettingsFence(id));
      await lockSourceSpaces(tx, userId, readable);
      await tx.query("SELECT id FROM sessions WHERE id=$1 FOR UPDATE", [run.session_id]);
      const attemptNumber = await launchReads(tx, run, caller, true, notesOnly);
      if (attemptNumber === null) throw new HttpError(403, "The account query launch is no longer authorized.");

      // Where this launch's model call goes: the lease minted for this very launch and its live grant
      // (`launchDestinationFor`), on the binding its executor recorded on the Run's row.
      const recorded = await recordedLaunchRun(tx, run.space_id, run.id, { lock: true });
      if (!recorded) throw new HttpError(403, "The account query launch is no longer authorized.");
      // The lease judged must still be this launch's when the release commits (`guardCommit`).
      const destinationFor = launchDestinationFor(tx, recorded, { launchId: launchId, providerId: recorded.model_provider_id }, { lock: true, guardCommit: true });

      // A read that records each row records only the rows no receipt of this Run's same selector names yet — an
      // earlier call's or a card display's (`cardReceipts`), by the selector's key, never its redacted stored form.
      // Every display holds the person's Assistant lock too, and this snapshot opened after it was taken, so the two
      // take turns and each sees what the other recorded.
      const recordedRows = recordsRows(input) ? receiptRows(await cardReceipts(tx, run.space_id, run.id, selectorKey, keyOf)) : undefined;
      // A selector whose result is withheld whatever it holds (`selectorWithheld`) is not read for the model at all:
      // the same withholding for a position, none or a refusal, and the same work behind it. Its card re-reads it.
      const fixed = input.kind === "entry" ? selectorWithheld(input, run.space_id) : null;
      // A Notes search's candidates: every Space the person reads now (`readable`, the Personal Space among them).
      // Which it gives the model, each Space's live gate chooses (`notesSearchDelivery`).
      const notesSearch = input.kind === "notes_search"
        ? await notesSearchScope(tx, userId, run.space_id, [run.space_id, ...readable.filter(id => id !== run.space_id)])
        : undefined;
      // Read for the model: an entry it reads by its own page alone is not read for the browser here (`model`).
      const scope = notesOnly ? await noteAudience(tx, run, userId, input) : null;
      const result = fixed ? null : await readAccount(tx, { userId, config, model: true, ...(recordedRows && { recordedRows }), ...(notesSearch && { notesSearch }), ...(prepared !== undefined && { prepared }) }, input);
      const notify = new Map<string, boolean>();
      // The Source lineage of every row let through, by Space: what the retained context is judged by on resume.
      const sourceDependencies: SourceDependencyCollector = new Map();
      // The launch's Provider and every upstream reading Run's Provider, in every Space the rows came from, are held
      // together once the release is judged, in the global phased order (`withProviderRouteHold`).
      const delivery: Delivery = !result ? { delivered: false, reason: fixed! }
        : await withProviderRouteHold(tx, () => modelDelivery(tx, run, userId, result, notify, sourceDependencies, destinationFor, config, scope?.candidates));
      if (scope) await scope.verify(delivery, async reader => {
        const other = await readAccount(tx, { userId: reader, config, model: true }, input);
        return withProviderRouteHold(tx, () => modelDelivery(tx, run, reader, other, new Map(), new Map(), destinationFor, config, scope.candidates));
      });
      // Withheld as unverifiable only because this attempt's preparation did not hold what its snapshot shows — skipped by
      // a gate since opened, or a body pointer moved after it was sealed: prepared and read again while attempts remain.
      if (prepare && attempt < ACCOUNT_READ_ATTEMPTS && !delivery.delivered && delivery.reason === "unverifiable_source"
        && (preparation === "skipped" || (prepared as { stale?: unknown } | undefined)?.stale === true)) throw new PreparationUnsettled();
      // Team rows were judged by the person's Project and Room reads in this snapshot:
      // pin them, so a revocation committed since retries the read and one committing
      // later waits for this release; the Session keeps them for the resume check.
      // A withholding derived from Spaces' rows (`dependsOn`: a Notes search too large to give, a row offered by its id to
      // be read in passages) told the model of them:
      // they are consulted alike, though no row reaches the ledger, a notice or a read log below.
      const consulted = delivery.delivered ? [...new Set([...delivery.sources.keys(), ...delivery.consulted ?? []])].sort()
        : [...delivery.dependsOn?.keys() ?? []].sort();
      const authority = new Map<string, ReaderAuthority>();
      for (const space of consulted) {
        if (space !== run.space_id) authority.set(space, await pinReaderAuthority(tx, space, userId,
          delivery.delivered ? delivery.sources.get(space) ?? [] : delivery.dependsOn?.get(space) ?? []));
      }
      caller.signal?.throwIfAborted();
      const agentId = await resolveAgentActorId(tx, run.space_id, run.agent_id);
      // Pin the version actually delivered, including a text passage. Reading
      // an earlier body never authorizes editing a guessed later revision.
      const body = delivery.delivered && input.kind === "entry" && input.read === "notes.get"
        ? (delivery.result as {result?: {version?: number; text_version?: string}})?.result : undefined;
      const event = await new PgRunRepository(tx).appendRunEvent({
        run_id: run.id, space_id: run.space_id, attempt_number: attemptNumber,
        event_type: "action_completed", status: "succeeded",
        actor_id: agentId,
        metadata_json: {
          action_id: tool,
          action_version: 1,
          tool_call_id: context.idempotency_key,
          policy_decision_record_id: context.policy_decision?.policy_decision_record_id,
          instructed_by_user_id: userId,
          ok: true,
          // Selector and counts only; rows are re-read for display and never stored here. The selector is stored as
          // evidence (redacted where secret-shaped); the card and its deduplication go by its key (`SELECTOR_KEY`).
          account_read: input,
          ...(input.kind === "notes_search" || (input.kind === "entry" && input.read.startsWith("notes."))
            ? await conversationNoteInputs(tx,run.space_id,delivery) : {}),
          ...(scope && delivery.delivered && delivery.count > 0 && {scoped_note_proof:await scopedNoteProof(tx,run,scope,sourceDependencies)}),
          ...(body && { note_read_version: body.version ?? body.text_version }),
          [SELECTOR_KEY]: selectorKey,
          // The Activity projection the model received (`legacyActivityReadsDelivered` judges older receipts).
          ...(input.kind === "entry" && ACTIVITY_READS.has(input.read) && { activity_projection: ACTIVITY_PROJECTION }),
          // How a source link read pinned the targets it named, and a Knowledge review summary the items and sources
          // its count drew on (`legacyProjectedReadsDelivered` judges older receipts).
          ...(input.kind === "entry" && input.read === "relations.source_links" && { source_link_projection: SOURCE_LINK_PROJECTION }),
          ...(input.kind === "entry" && input.read === "knowledge.candidates.review_summary" && { review_summary_projection: REVIEW_SUMMARY_PROJECTION }),
          // A reading position: Personal Space only, never a Source snapshot's (`legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "reader.documents.position" && { reader_position_projection: READER_POSITION_PROJECTION }),
          // A document's annotations: each quote pinned with its proven body version (`legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "reader.documents.annotations" && { reader_annotation_projection: READER_ANNOTATION_PROJECTION }),
          // A document's text: whole-character passages naming their text's version, an excerpt pinned to its revision
          // (`READER_BODY_PROJECTION`, `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "reader.documents.get" && { reader_body_projection: READER_BODY_PROJECTION }),
          // A Note's body: the Note pinned through its own gate at its level and grant generation (`NOTE_BODY_PROJECTION`,
          // `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && NOTE_BODY_READS.has(input.read) && { note_body_projection: NOTE_BODY_PROJECTION }),
          // An annotation's discussion: each thread and comment given pinned as itself (`READER_DISCUSSION_PROJECTION`,
          // `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "reader.annotations.threads" && { reader_discussion_projection: READER_DISCUSSION_PROJECTION }),
          // A Task's evaluations: each only with its Run read in full as the person alone, pinned there (`legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "tasks.evaluations" && { task_evaluation_projection: TASK_EVALUATION_PROJECTION }),
          // A Task's work view: each output Artifact counted and pinned by its whole detail gate as the person alone
          // (`TASK_WORK_PROJECTION`, `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "tasks.work" && { task_work_projection: TASK_WORK_PROJECTION }),
          // A read that can give a Research output: each pinned through its own detail gate as the person alone, with
          // the generation of everything its call rested on (`RESEARCH_INPUT_PROJECTION`, `legacyResearchRuns`).
          ...(input.kind === "entry" && RESEARCH_CARRYING_READS.has(input.read) && { research_input_projection: RESEARCH_INPUT_PROJECTION }),
          // The notifications summary: each alert pinned as its Activity record (`legacyProjectedReadsDelivered`).
          ...(input.kind === "notifications" && { notifications_projection: NOTIFICATIONS_PROJECTION }),
          // A Room's conversations: each as its own record in creation order (`legacyProjectedReadsDelivered`); the
          // card describes the model's page by it alone (`model_projection`).
          ...(input.kind === "entry" && input.read === "rooms.conversations" && { room_conversation_projection: ROOM_CONVERSATION_PROJECTION }),
          // A Room's transcript: pages among the messages people wrote alone, each pinned (`legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && input.read === "rooms.conversation_messages" && { room_message_projection: ROOM_MESSAGE_PROJECTION }),
          // A read whose rows are served through a Task: each such Task recorded at the level the read needed
          // (`TASK_GATE_PROJECTION`, `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && TASK_GATED_READS.has(input.read) && { task_gate_projection: TASK_GATE_PROJECTION }),
          // A Task–Inquiry Thread link read: each link recorded whole with its Thread's generation (`task_inquiry_links`,
          // `TASK_INQUIRY_LINK_PROJECTION`, `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && TASK_INQUIRY_LINK_CARRYING_READS.has(input.read) && { task_inquiry_link_projection: TASK_INQUIRY_LINK_PROJECTION }),
          // An account read whose model page scans the open Spaces: every Space it scanned recorded as consulted
          // (`ACCOUNT_SCAN_PROJECTION`; an earlier build's receipt without it isolates its Session).
          ...(input.kind === "entry" && personReads()[input.read].modelSpaces && { [ACCOUNT_SCAN_PROJECTION_KEY]: ACCOUNT_SCAN_PROJECTION }),
          // These reads now pin any row ID their too-large result offers. The mark is internal and carries no ID.
          ...(input.kind === "entry" && Object.hasOwn(ROW_PASSAGE_READS, input.read) && { [ROW_HINT_PROJECTION_KEY]: ROW_HINT_PROJECTION }),
          // A Task's work view or history: each event naming a Thread given only as its whole current link
          // (`TASK_EVENT_LINK_PROJECTION`, `legacyProjectedReadsDelivered`).
          ...(input.kind === "entry" && TASK_INQUIRY_LINK_BESIDE_READS.has(input.read) && { task_event_link_projection: TASK_EVENT_LINK_PROJECTION }),
          // A Task's history: the events its model page actually gave, by id — internal audit, never served — so a notice
          // of this delivery is read back by them, not by a time bound (`storedNoticeGroups`).
          ...(input.kind === "entry" && input.read === "tasks.work_history" && delivery.delivered
            && deliveredEventIds(delivery.result) && { [DELIVERED_TASK_EVENTS]: deliveredEventIds(delivery.result) }),
          // Relations identity and note receipts use a key that attests to a full read, including an empty list;
          // a read that records each row names the rows it recorded now.
          // A selector withheld before its read recorded nothing (`selectorWithheld`: none records reads).
          ...(input.kind === "entry" && (recordsRows(input)
            ? { [READ_RECORDED_ROWS]: result ? rowsOf(result).filter(id => !recordedRows?.has(id)) : [] }
            : { [requiresFullReadReceipt(input) ? FULL_READ_RECORDED : READ_RECORDED]: !!result && recordedRead(result) })),
          // A Notes search: how it chose what it searched (`NOTES_SEARCH_PROJECTION`); the Spaces it searched, the card's
          // fixed scope, and those whose Notes the model was given with how many — internal, never served as kept; and
          // how many open Spaces it left past its bound, for the person's card alone.
          ...(input.kind === "notes_search" && {
            [NOTES_SEARCH_PROJECTION_KEY]: NOTES_SEARCH_PROJECTION,
            [NOTES_SEARCH_SPACES]: delivery.notesSearch?.searched ?? [],
            [MODEL_SPACES]: delivery.delivered ? delivery.modelSpaces ?? [] : [],
            [NOTES_SEARCH_NOT_SEARCHED]: delivery.notesSearch?.notSearched ?? 0,
            // A withholding recorded with the Spaces it was measured on (`dependsOn`): attributed, unlike an earlier
            // build's (`legacyUnattributedSql`).
            ...(!delivery.delivered && delivery.dependsOn && { [NOTES_SEARCH_WITHHOLDING_KEY]: NOTES_SEARCH_WITHHOLDING }),
          }),
          model_delivery: delivery.delivered
            ? { delivered: true, count: delivery.count, withheld: delivery.withheld, ...(delivery.withheldReason && { withheld_reason: delivery.withheldReason }),
              // Rows given only in part (`Delivery.narrowed`): the card never says they were given in full.
              ...(delivery.narrowed && { narrowed: delivery.narrowed }),
              // A query's refusal the model was given, or its success that gave it no row (an empty page, a null
              // body): said explicitly, so a card never has to guess between the two from a zero count.
              ...(delivery.refused ? { refused: true }
                : input.kind === "entry" && delivery.count === 0 && delivery.withheld === 0 && { empty: true }) }
            : { delivered: false, reason: delivery.reason, ...(delivery.retryLimit && { retry_limit: delivery.retryLimit }) },
        },
      });
      if (!event) throw new HttpError(409, "The account query receipt could not be saved.");
      if (delivery.delivered && delivery.count > 0) {
        // Rows from another Space leave it for this Run's model: one ledger
        // record per Run and source Space with the canonical pointers of
        // every released object, announced to its members when the composer
        // said it would be; cross-person objects also enter that Space's B11
        // read log. Every released row has pointers (`entryDelivery`), so a
        // Team release always reaches the ledger.
        for (const [space, pointers] of [...delivery.sources].sort(([a], [b]) => a.localeCompare(b))) {
          if (space === run.space_id) continue;
          const types = byType(pointers);
          if (!types.size) throw new HttpError(409, "The account query result could not be attributed.");
          await recordRunContentEgress(tx, {
            sourceSpaceId: space, actorUserId: userId, personalSpaceId: run.space_id, runId: run.id,
            sourcePointers: [...types].flatMap(([type, ids]) => ids.map(id => ({ resource_type: type, id }))),
            groups: delivery.rows?.get(space)?.map(row => egressGroup(row.pointers, row.root, row.association)) ?? pointers.map(pointer => egressGroup([pointer])),
            notify: notify.get(space) === true, catalogRoot: config.catalogRoot, config, receiptEventId: event.id,
          });
          // The B11 read log counts the content the model received: an object a row names by reference alone
          // (`referenceOnly`, a reduced Proposal link's writing Run) is in the ledger and its notice, never read here.
          for (const [type, ids] of byType(carried(pointers))) if (contentResourceDefinition(type)) await new ContentAccessAuditService(tx).recordReads({
            spaceId: space, resourceType: type, resourceIds: ids, viewerUserId: userId,
            accessType: "context_injection", reason: "Web personal Assistant model release", agentId: run.agent_id, runId: run.id,
          });
        }
        // The owner's log, one row set per canonical type (each id keeps its own type), of the content carried.
        for (const [type, ids] of byType(carried([...delivery.sources.values()].flat()))) await recordAgentDataRead(tx, {
          spaceId: run.space_id, ownerUserId: userId, runId: run.id, agentId: run.agent_id,
          actionId: tool, resourceType: type,
          resourceIds: ids, dataClass: "personal", grantId: null, launchId: caller.launchId,
        });
      }
      // The same history gate as managed search: once account content, an
      // empty result of a source Space, or a withholding is in this Session's
      // model context, WeChat no longer continues it, and a later turn that
      // resumes or replays this context rechecks every source Space first.
      // Rows a delivered page left out are on the person's receipt alone: the
      // model is told neither how many nor why (below), so they are never in
      // that context.
      if (!delivery.delivered || delivery.count > 0 || consulted.length > 0) {
        const recorded = new Map<string, SourceDependencies | null>([...sourceDependencies].filter(([space]) => consulted.includes(space)));
        // A withholding's Space whose rows no Source dependency can be stated for (`dependsOn` null) is recorded as
        // unverifiable: the context holding it is never resumed and the Run's replies are not given back.
        for (const [space, pointers] of delivery.delivered ? [] : delivery.dependsOn ?? []) if (pointers === null) recorded.set(space, null);
        // The Assistant has its own retained-context proof. A scoped Note read
        // cannot use that proof for a different Agent or a changing Room.
        if (notesOnly) {
          if (delivery.delivered && delivery.count > 0) await recordScopedNotes(tx,run.session_id!,run.space_id,run.id);
        } else await recordModelContextSources(tx, { sessionId: run.session_id!, runId: run.id }, consulted, authority, recorded);
      }
      return delivery;
    }, {
      lockKey: personalAssistantLockKey(userId),
      attempts: ACCOUNT_READ_ATTEMPTS,
      ...(prepare && { beforeAttempt: prepare }),
      fences: async db => (await listReadableSpaces(db, userId)).map(space => egressSettingsFence(space.id)),
      // The receipt's index follows the Run's last event as of the snapshot: one the runtime appended since
      // takes that index first. The whole read runs again on a snapshot that sees it, nothing of it kept.
      // A deadlock with a Project or Room writer (40P01) also leaves nothing behind: read again.
      retryOn: error => error instanceof PreparationUnsettled
        || isUniqueViolation(error, "uq_run_events_space_run_event_index") || (error as { code?: unknown })?.code === "40P01",
      onExhausted: () => new HttpError(409, "The account query could not read a consistent state; try again."),
    });
    const modelResult = delivery.delivered
      ? {
        ok: true, tool, display_requested: !notesOnly, delivered: true,
        // Rows the page left out — how many and why — are on the receipt for the person's card alone: the model's page
        // reads as one that never had them (its position counts only rows it may receive, `releasablePage`).
        result: delivery.result,
      }
      : {
        ok: true, tool, display_requested: !notesOnly, delivered: false, withheld_reason: delivery.reason,
        ...(delivery.retryLimit && { retry_with: input.kind === "notes_search" ? { limit: delivery.retryLimit } : { query: { limit: String(delivery.retryLimit) } } }),
        // A single result too large to give whole, offered as passages (a long Note's `text_offset`).
        ...(!delivery.retryLimit && delivery.retryQuery && { retry_with: { query: delivery.retryQuery } }),
      };
    return {
      modelResult,
      summary: { ok: true, tool_name: tool },
    };
  });
}

export async function readPersonalAccountResults(
  db: Queryable,
  owner: { userId: string; spaceId: string; sessionId: string },
  runIds: string[],
  config: ServerConfig,
): Promise<Map<string, PersonalAccountReadDisplay[]>> {
  const results = new Map<string, PersonalAccountReadDisplay[]>();
  if (!runIds.length) return results;
  // Every receipt of the Runs' latest attempts, by stored selector: a card is one selector key of a Run
  // (`receiptSelectorKey`) with the delivery of its latest call, and all its receipts say what was recorded.
  const { rows } = await db.query<{
    run_id: string; selection: unknown; key: unknown; delivery: unknown; projection: unknown; message_projection: unknown;
    model_spaces: unknown; notes_spaces: unknown; notes_projection: unknown; not_searched: unknown;
    receipt_id: string; event_index: number; receipt: ReceiptRecord;
  }>(
    `SELECT e.run_id,e.event_index,e.metadata_json->'account_read' AS selection,e.metadata_json->'${SELECTOR_KEY}' AS key,
            e.metadata_json->'model_delivery' AS delivery,
            e.metadata_json->'room_conversation_projection' AS projection,e.metadata_json->'room_message_projection' AS message_projection,
            e.metadata_json->'${MODEL_SPACES}' AS model_spaces,e.metadata_json->'${NOTES_SEARCH_SPACES}' AS notes_spaces,
            e.metadata_json->'${NOTES_SEARCH_PROJECTION_KEY}' AS notes_projection,e.metadata_json->'${NOTES_SEARCH_NOT_SEARCHED}' AS not_searched,
            e.id AS receipt_id,${RECEIPT_RECORD_SQL} AS receipt
       FROM run_events e
       JOIN runs r ON r.id=e.run_id AND r.space_id=e.space_id
      WHERE r.space_id=$1 AND r.session_id=$2 AND r.owner_user_id=$3 AND r.instructed_by_user_id=$3
        AND r.visibility='private' AND r.project_id IS NULL AND r.id=ANY($4::varchar[])
        AND e.event_type='action_completed' AND e.status='succeeded' AND e.metadata_json->>'action_id'=$5
        AND e.metadata_json->'automatic_note_recall' IS DISTINCT FROM 'true'::jsonb
        AND e.attempt_number=(SELECT max(a.attempt_number) FROM run_attempts a
          WHERE a.space_id=r.space_id AND a.run_id=r.id)
      ORDER BY e.run_id,e.metadata_json->'account_read',e.event_index`,
    [owner.spaceId, owner.sessionId, owner.userId, runIds, PERSONAL_ACCOUNT_READ_ACTION],
  );
  if (!rows.length) return results;
  const keyOf = await selectorKeyer(config);
  type Row = (typeof rows)[number];
  const cards = new Map<string, { run_id: string; key: string | null; first: Row; latest: Row; receipts: ReceiptRecord[] }>();
  for (const row of rows) {
    const key = receiptSelectorKey(keyOf, row);
    // A receipt from before keys were kept whose stored selector was redacted matches no read, and no other receipt:
    // it is a card of its own, shown without a re-read.
    const group = key ?? (displayAccountSelection(row.selection) ? `receipt:${row.receipt_id}` : null);
    if (!group) continue;
    const card = cards.get(`${row.run_id}:${group}`);
    if (!card) cards.set(`${row.run_id}:${group}`, { run_id: row.run_id, key, first: row, latest: row, receipts: [row.receipt] });
    else {
      // Equivalent selectors stored differently are one card: its latest call is the latest of any of them.
      if (row.event_index > card.latest.event_index) card.latest = row;
      if (row.event_index < card.first.event_index) card.first = row;
      card.receipts.push(row.receipt);
    }
  }
  const byRequest = new Map<string, PersonalAccountReadResult>();
  for (const { run_id, key, first, latest, receipts } of cards.values()) {
    // Read again, and shown, as a reader of the Run is shown it: a param its route does not name dropped before what is
    // kept is validated (`storedAccountSelection`), a credential-shaped name redacted (`publicAccountSelection`). A
    // redacted Notes search the redaction made longer than any accepted is kept for display alone
    // (`displayAccountSelection`): redacted, its card is never read again.
    const kept = displayAccountSelection(latest.selection);
    if (!kept) continue;
    const request = publicAccountSelection(kept);
    const delivery = modelDeliveryOf(latest.delivery);
    // The projection the latest call's model got, as its own receipt names it (the formal read's completion event, in
    // the transaction that released it): a Room conversation list's and a Room transcript's cards are described by it.
    const named = request.kind !== "entry" ? undefined
      : request.read === "rooms.conversations" ? latest.projection
        : request.read === "rooms.conversation_messages" ? latest.message_projection : undefined;
    const projection = typeof named === "number" ? named : undefined;
    if (request.kind === "notes_search") {
      // A Notes search re-reads only the Spaces its own receipt says it searched (`notesSearchCard`), never shared across Runs.
      const previous = results.get(run_id) ?? [];
      previous.push({
        ...await notesSearchCard(db, owner, request, latest, !key || selectorRedacted(request), config),
        card_id: first.receipt_id, ...(delivery && { model_delivery: delivery }),
      });
      results.set(run_id, previous);
      continue;
    }
    const recorded = receipts.some(receipt => receiptRecorded(request, receipt));
    const rows = receiptRows(receipts);
    let result: PersonalAccountReadResult | undefined;
    if (!key || selectorRedacted(request)) {
      // The selector the read received is not kept, and its stored form would read something else: shown as
      // unavailable, with what the model received, and nothing re-read or recorded.
      result = request.kind === "entry"
        ? { ...request, error: { status: 410, detail: "This read's selector was not kept; ask again to see it now." } }
        : undefined;
      if (!result) continue;
    } else if (continuesModelPage(request)) {
      // The model asked to read on by a continuation its own earlier page gave it (a `page_token`, or a Notes cursor
      // before they became one first batch): that page was the model's and is not kept. The browser's page knows no such cursor and would show its
      // first rows in its place, so nothing is re-read: the card says so, and its receipt alone says what the model got
      // — that page, a withholding, or only a refusal (the card then claims no page was read on).
      const previous = results.get(run_id) ?? [];
      previous.push({ ...request as PersonalAccountContinuedModelPage, model_page: "continued", card_id: first.receipt_id, ...(delivery && { model_delivery: delivery }) });
      results.set(run_id, previous);
      continue;
    } else {
      const card = { runId: run_id, key, receiptId: latest.receipt_id };
      // Read again as the person now (a revocation is seen). A recording read whose record does not exist yet
      // for this card — its launch's read was refused, or its receipt predates `READ_RECORDED` — records its
      // first successful display, once (`firstDisplay`); every other display records nothing.
      result = !recorded && recordingRead(request) && !recordsRows(request)
        ? await firstDisplay(db, owner, card, request, keyOf, config)
        : byRequest.get(key);
      if (!result) {
        result = await readAccount(db, { userId: owner.userId, config, redisplay: true }, request);
        byRequest.set(key, result);
      }
      // A read that records each row: a row this card serves that no receipt of it names yet is recorded, once (`rowDisplay`).
      if (recordsRows(request) && rowsOf(result).some(id => !rows.has(id))) result = await rowDisplay(db, owner, card, request, keyOf, config);
    }
    const previous = results.get(run_id) ?? [];
    // The card's display identity is its first receipt's event: stable across refreshes and calls, distinct for two
    // selectors stored alike, and neither the selector, its key nor a digest of it.
    previous.push({
      ...browserResult(result), card_id: first.receipt_id, ...(delivery && { model_delivery: delivery }),
      ...(projection !== undefined && { model_projection: projection }),
    });
    results.set(run_id, previous);
  }
  return results;
}

/**
 * The card's copy of a read: an entry's body as its browser route sends it
 * (`browserBody`), so a field only its attribution needs (a Room detail's
 * audience ids) stays on the server.
 */
function browserResult(result: PersonalAccountReadResult): PersonalAccountReadResult {
  if (result.kind !== "entry" || "error" in result) return result;
  const entry = personReads()[result.read];
  return entry.browserBody ? { ...result, result: entry.browserBody(result.result) } : result;
}

/**
 * Whether `request` asked to read on by a continuation only the model's own earlier page gave it: a releasable page's
 * `next_page_token` (`MODEL_PAGE_TOKEN_QUERY`), or a model page's former cursor (`PersonReadEntry.retiredModelCursor`).
 * The browser's read knows neither and would show its first page in that page's place.
 */
function continuesModelPage(request: PersonalAccountReadRequest): boolean {
  if (request.kind !== "entry") return false;
  if (request.query?.[MODEL_PAGE_TOKEN_QUERY]?.trim()) return true;
  return !!personReads()[request.read].retiredModelCursor && !!request.query?.cursor;
}

/** Whether `request` names an entry read that records each read. */
function recordingRead(request: PersonalAccountReadRequest): boolean {
  return request.kind === "entry" && !!personReads()[request.read].recordsReads;
}

/**
 * The card's display of a recording read with no record yet. Displays of one
 * selector of a Run take turns (a transaction lock on the Run and selector),
 * and each first checks every receipt of that selector again, so a display
 * that waited on another's commit, or found a newer receipt of a Run still
 * running, records nothing. The receipt is then claimed (`DISPLAY_RECORDED`)
 * and the read runs as a first read and records itself. A read refused now
 * (the person still may not see it) records nothing and gives the claim
 * back, so the display that first succeeds is the one recorded.
 */
async function firstDisplay(
  db: Queryable, owner: { userId: string; spaceId: string }, receipt: CardRef,
  request: PersonalAccountReadRequest, keyOf: SelectorKeyer, config: ServerConfig,
): Promise<PersonalAccountReadResult | undefined> {
  return withQueryableTransaction(db, async tx => {
    const receipts = await lockedCardReceipts(tx, owner, receipt, keyOf);
    if (receipts.some(row => receiptRecorded(request, row))) return undefined;
    const claimKey = requiresFullReadReceipt(request) ? DISPLAY_FULL_READ_RECORDED : DISPLAY_RECORDED;
    const claimed = await tx.query(
      `UPDATE run_events SET metadata_json=metadata_json || jsonb_build_object('${claimKey}',true)
        WHERE id=$1 AND NOT COALESCE(metadata_json->'${claimKey}'='true'::jsonb,false) RETURNING id`, [receipt.receiptId],
    );
    if (!claimed.rowCount) return undefined;
    const result = await readAccount(tx, { userId: owner.userId, config }, request);
    if (!recordedRead(result)) {
      await tx.query(`UPDATE run_events SET metadata_json=metadata_json - '${claimKey}' WHERE id=$1`, [receipt.receiptId]);
    }
    return result;
  });
}

/** A card: one selector key of a Run, and its latest receipt. */
interface CardRef { runId: string; key: string; receiptId: string }

/** The receipts of one card (a Run's selector key), once that card's displays take turns on it. */
async function lockedCardReceipts(
  tx: Queryable, owner: { spaceId: string }, receipt: CardRef, keyOf: SelectorKeyer,
): Promise<ReceiptRecord[]> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`personal-account-card:${receipt.runId}:${receipt.key}`]);
  return cardReceipts(tx, owner.spaceId, receipt.runId, receipt.key, keyOf);
}

/** Every receipt of a Run's account reads with this selector key (`receiptSelectorKey`), of any attempt. */
async function cardReceipts(tx: Queryable, spaceId: string, runId: string, key: string, keyOf: SelectorKeyer): Promise<ReceiptRecord[]> {
  return (await tx.query<{ selection: unknown; key: unknown; receipt: ReceiptRecord }>(
    `SELECT e.metadata_json->'account_read' AS selection,e.metadata_json->'${SELECTOR_KEY}' AS key,${RECEIPT_RECORD_SQL} AS receipt
       FROM run_events e WHERE e.space_id=$1 AND e.run_id=$2 AND e.event_type='action_completed'
        AND e.status='succeeded' AND e.metadata_json->>'action_id'=$3`,
    [spaceId, runId, PERSONAL_ACCOUNT_READ_ACTION],
  )).rows.filter(row => receiptSelectorKey(keyOf, row) === key).map(row => row.receipt);
}

/**
 * The card's display of a read that records each row, serving a row its receipts do not name yet. Displays of one
 * card take turns (`lockedCardReceipts`) and each reads its receipts again, so a display that waited on another's
 * commit records only what that one did not. The read records the rows no receipt names (`recordedRows`) and the
 * receipt then names them, in one transaction: a row is recorded at the first display that serves it, once.
 */
async function rowDisplay(
  db: Queryable, owner: { userId: string; spaceId: string }, receipt: CardRef,
  request: PersonalAccountReadRequest, keyOf: SelectorKeyer, config: ServerConfig,
): Promise<PersonalAccountReadResult> {
  return withQueryableTransaction(db, async tx => {
    const recorded = receiptRows(await lockedCardReceipts(tx, owner, receipt, keyOf));
    const result = await readAccount(tx, { userId: owner.userId, config, recordedRows: recorded }, request);
    const added = rowsOf(result).filter(id => !recorded.has(id));
    if (added.length) {
      await tx.query(
        `UPDATE run_events SET metadata_json=jsonb_set(metadata_json,'{${DISPLAY_RECORDED_ROWS}}',
           COALESCE(metadata_json->'${DISPLAY_RECORDED_ROWS}','[]'::jsonb) || $2::jsonb) WHERE id=$1`,
        [receipt.receiptId, JSON.stringify(added)],
      );
    }
    return result;
  });
}

/** A Notes search receipt's given Spaces (`MODEL_SPACES`), kept to their ids and counts. */
function modelSpacesOf(value: unknown): Array<{ space_id: string; count: number }> {
  return Array.isArray(value) ? value.flatMap(item => typeof item?.space_id === "string" && typeof item.count === "number"
    ? [{ space_id: item.space_id as string, count: item.count as number }] : []) : [];
}

/**
 * A Notes search's card. Its receipt keeps the Spaces it searched (`NOTES_SEARCH_SPACES`) on the server: the card re-reads
 * those of them the person still reads now as the person — never a Space the search did not cover, whatever the turn
 * disclosed or the person reads since — and serves per Space only what the model was given of a Space it lists; the
 * Spaces given then that the person no longer reads are a count (`model_spaces_gone`), never named. A receipt whose
 * query was redacted (`query`) or written before the Spaces it searched were kept (`scope`: no
 * `NOTES_SEARCH_PROJECTION`, or a scope in another form) is shown with what the model received and nothing re-read or
 * assumed: no Space listed, named or counted beyond its receipt's own totals.
 */
async function notesSearchCard(
  db: Queryable, owner: { userId: string; spaceId: string }, request: Extract<PersonalAccountReadRequest, { kind: "notes_search" }>,
  receipt: { notes_spaces: unknown; notes_projection: unknown; model_spaces: unknown; not_searched: unknown }, redacted: boolean,
  config: ServerConfig,
): Promise<Omit<Extract<PersonalAccountReadDisplay, { kind: "notes_search" }>, "card_id">> {
  const current = receipt.notes_projection === NOTES_SEARCH_PROJECTION;
  const notSearched = current && typeof receipt.not_searched === "number" && receipt.not_searched > 0 ? { not_searched: receipt.not_searched } : {};
  const searched = Array.isArray(receipt.notes_spaces) && receipt.notes_spaces.every(id => typeof id === "string") ? receipt.notes_spaces as string[] : null;
  if (redacted) return { ...request, spaces: [], search_unavailable: "query", ...notSearched };
  if (!current || !searched) return { ...request, spaces: [], search_unavailable: "scope" };
  const scope = await notesSearchScope(db, owner.userId, owner.spaceId, searched);
  const result = await readAccount(db, { userId: owner.userId, config, redisplay: true, notesSearch: scope }, request);
  const listed = new Set(scope.spaces.map(space => space.id));
  const given = modelSpacesOf(receipt.model_spaces);
  const gone = given.filter(space => !listed.has(space.space_id)).length;
  return {
    ...result, model_spaces: given.filter(space => listed.has(space.space_id)),
    ...(gone > 0 && { model_spaces_gone: gone }), ...notSearched,
  };
}

/** The receipt's delivery, kept to its counts and reasons. */
function modelDeliveryOf(value: unknown): PersonalAccountModelDelivery | undefined {
  const stored = value as Record<string, unknown> | null;
  if (stored?.delivered === true && typeof stored.count === "number" && typeof stored.withheld === "number") {
    return {
      delivered: true, count: stored.count, withheld: stored.withheld,
      ...(typeof stored.withheld_reason === "string" && { withheld_reason: stored.withheld_reason }),
      ...(typeof stored.narrowed === "number" && stored.narrowed > 0 && { narrowed: stored.narrowed }),
      ...(stored.refused === true ? { refused: true } : stored.empty === true && { empty: true }),
    };
  }
  if (stored?.delivered === false && typeof stored.reason === "string") {
    return { delivered: false, reason: stored.reason, ...(typeof stored.retry_limit === "number" && { retry_limit: stored.retry_limit }) };
  }
  return undefined;
}
