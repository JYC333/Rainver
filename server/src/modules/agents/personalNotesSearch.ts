import {
  NOTES_SEARCH_DEFAULT_LIMIT,
  NOTES_SEARCH_MAX_SPACES,
  type PersonalAccountReadRequest,
  type PersonalAccountReadResult,
  type PersonalNotesSearchSpace,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import { readPersonEntry } from "../systemActions/personReads.js";
import type { ReadPointer } from "../systemActions/personReadEntry.js";
import { MAX_MODEL_RESULT_CHARS, type Delivery, type DeliveredRow, type NotesSearchCoverage, type SourceGate, type WithheldReason } from "./personalAccountDelivery.js";

type NotesSearch = Extract<PersonalAccountReadRequest, { kind: "notes_search" }>;
type NotesSearchResult = Extract<PersonalAccountReadResult, { kind: "notes_search" }>;
type EntryResult = Extract<PersonalAccountReadResult, { kind: "entry" }>;

/** A Space a Notes search may cover. */
export interface NotesSearchSpace { id: string; name: string; kind: "personal" | "team" | "household" }

/** The Spaces a Notes search may cover, in order. */
export interface NotesSearchScope { spaces: NotesSearchSpace[] }

/**
 * Of `ids`, in their order, the Spaces a Notes search may cover that the person still reads now: every Space they are
 * an active member of — Personal, Team or Household alike (ADR 0013, 2026-12-06).
 *
 * - The launch passes the Personal Space first and then every other Space the person reads now: its candidates.
 *   Which of them it searches is chosen by their live gates (`notesSearchDelivery`).
 * - A card passes the Spaces its receipt says the search covered (`NOTES_SEARCH_SPACES`): never more, nor others.
 */
export async function notesSearchScope(
  db: Queryable, userId: string, personalSpaceId: string, ids: readonly string[],
): Promise<NotesSearchScope> {
  const order = [...new Set(ids)];
  const { rows } = await db.query<{ id: string; name: string; type: string }>(
    `SELECT s.id,s.name,s.type FROM spaces s
       JOIN space_memberships m ON m.space_id=s.id AND m.user_id=$1 AND m.status='active'
       JOIN users person ON person.id=m.user_id AND person.status='active'
      WHERE s.id=ANY($2::varchar[])`,
    [userId, order],
  );
  const readable = new Map(rows.map(row => [row.id, row]));
  return {
    spaces: order.flatMap((id): NotesSearchSpace[] => {
      const space = readable.get(id);
      if (!space) return [];
      if (id === personalSpaceId) return [{ id, name: space.name, kind: "personal" }];
      return [{ id, name: space.name, kind: space.type === "household" ? "household" : "team" }];
    }),
  };
}

/** One Space's part of a Notes search: that Space's own `notes.list` searched by `q`, its first `limit` Notes. */
export function notesSearchEntry(request: NotesSearch, spaceId: string): Extract<PersonalAccountReadRequest, { kind: "entry" }> {
  return { kind: "entry", read: "notes.list", space_id: spaceId, query: { q: request.q, limit: String(request.limit ?? NOTES_SEARCH_DEFAULT_LIMIT) } };
}

/**
 * A Notes search as the person reads it: each Space of `scope` read by its own `notes.list` (`readPersonEntry`, the
 * browser route's function, membership checked as its session is), in the scope's order. The model's read (`model`)
 * reads no Note here: each Space's Notes are its own first batch, chosen at delivery (`notesSearchDelivery`).
 */
export async function readNotesSearch(
  db: Queryable, userId: string, request: NotesSearch, scope: NotesSearchScope | undefined, config: ServerConfig | undefined,
  options: { redisplay?: true; model?: true },
): Promise<NotesSearchResult> {
  const spaces: PersonalNotesSearchSpace[] = [];
  for (const space of scope?.spaces ?? []) {
    const read = await readPersonEntry(db, userId, notesSearchEntry(request, space.id), config, options);
    spaces.push({
      space_id: space.id, space_name: space.name, kind: space.kind,
      ...("error" in read ? { error: read.error } : { result: read.result }),
    });
  }
  return { ...request, spaces };
}

/**
 * What of a Notes search reaches the model, and what it covered (`notesSearch`, for its receipt alone).
 *
 * Every candidate is judged first by its own gate (`gate`: the same live membership and egress judgement as any
 * row's, all of them in id order, the order every release takes its locks in), and only those whose
 * rows may reach the model take one of the search's `NOTES_SEARCH_MAX_SPACES` places, in the candidates' order: a
 * closed Space neither takes a place nor pushes an open one out, so the model's result depends only on the open Spaces,
 * whatever closed ones the person also reads. Open ones past the bound are counted for the person's card, never told the
 * model. A Space whose gate refuses is not read for the model at all.
 *
 * Each searched Space is then delivered as its own `notes.list` read (`deliverEntry`: `entryDelivery` with the Run's
 * Space gate and Source release), in id order: its first batch of up to `limit` Notes the model may receive, chosen
 * before it is cut from that Space's own list (`notesModelPage`). The model is given, in the searched order, each Space
 * whose batch was released — its Notes in that Space's own list order, never ranked across Spaces — and nothing of any
 * other: no count, reason or error of a Space withheld, refused or left unsearched, nor of a Note passed over
 * (`untold`). Each given Space's pointers, rows and dependencies are its own read's, so its ledger record, notices, read
 * logs and retained-context record are exactly those of that Space's `notes.list` read. A search whose open Spaces are
 * none gives an empty list and consults nothing, so it records no Space for the retained context.
 *
 * Its size is judged on the whole batch (`deliverEntry` leaves each Space's own size to it): a result that does not fit
 * is withheld whole, with the largest smaller `limit` at which every given Space's batch fits together — offered only
 * when every searched Space was given or refused, so the smaller batches are provably those Spaces' first Notes; none
 * is offered otherwise. That withholding tells the model something of the Spaces it was judged on, though no Note is
 * given, so they are its dependencies (`dependsOn`): the retained context records and rechecks them as it would a
 * release's (queue, bind, history, WeChat), while the ledger, notices and read logs record nothing.
 */
export async function notesSearchDelivery(
  result: NotesSearchResult, gate: SourceGate, deliverEntry: (entry: EntryResult) => Promise<Delivery>,
): Promise<Delivery> {
  const verdicts = await gate(result.spaces.map(space => space.space_id));
  const open = result.spaces.filter(space => verdicts.get(space.space_id) === null);
  const searched = open.slice(0, NOTES_SEARCH_MAX_SPACES);
  const coverage: NotesSearchCoverage = { searched: searched.map(space => space.space_id), notSearched: open.length - searched.length };
  const delivered = new Map<string, Extract<Delivery, { delivered: true }>>();
  const withheldSpaces: string[] = [];
  for (const space of [...searched].sort((a, b) => a.space_id.localeCompare(b.space_id))) {
    const entry: EntryResult = { ...notesSearchEntry(result, space.space_id), ...("error" in space ? { error: space.error } : { result: space.result }) };
    const delivery = await deliverEntry(entry);
    // A Space withheld or refused is left out whole, untold: the receipt's `model_spaces` does not name it.
    if (!delivery.delivered) withheldSpaces.push(space.space_id);
    if (!delivery.delivered || delivery.refused) continue;
    delivered.set(space.space_id, delivery);
  }
  const given = searched.flatMap(space => {
    const delivery = delivered.get(space.space_id);
    if (!delivery) return [];
    const items = ((delivery.result as EntryResult & { result: { items?: unknown[] } }).result?.items) ?? [];
    return [{ space_id: space.space_id, space_name: space.space_name, kind: space.kind, items }];
  });
  const body = (spaces: typeof given, limit = result.limit ?? NOTES_SEARCH_DEFAULT_LIMIT) =>
    ({ kind: "notes_search" as const, q: result.q, limit, spaces });
  if (size(body(given)) > MAX_MODEL_RESULT_CHARS) {
    // Each given Space's batch is the first Notes of its own list the model may receive, so a smaller limit gives each
    // its first Notes of this batch: the largest at which the whole batch fits, with room for longer names on a retry.
    let fit = 0;
    const longest = Math.max(...given.map(space => space.items.length));
    for (let limit = longest - 1; limit >= 1 && !withheldSpaces.length && !fit; limit -= 1) {
      if (size(body(given.map(space => ({ ...space, items: space.items.slice(0, limit) })), limit)) + RETRY_SLACK <= MAX_MODEL_RESULT_CHARS) fit = limit;
    }
    // No Note is given, yet the withholding and its limit are told: measured on each given Space's actual batch, and
    // offered or not by whether a searched Space was withheld. Those Spaces are its dependencies as a release's would
    // be: a given one with the pointers of the Notes measured (their Source dependencies were collected as each batch
    // was judged); a withheld one by its Space, its rows being ones no Source dependency can be stated for (`null`).
    const dependsOn = new Map<string, ReadPointer[] | null>();
    for (const [space, delivery] of delivered) dependsOn.set(space, [...delivery.sources.get(space) ?? []]);
    for (const space of withheldSpaces) dependsOn.set(space, null);
    return { delivered: false, reason: "too_large", ...(fit >= 1 && { retryLimit: fit }), notesSearch: coverage, dependsOn };
  }
  const sources = new Map<string, ReadPointer[]>();
  const rows = new Map<string, DeliveredRow[]>();
  const consulted = new Set<string>();
  let count = 0, withheld = 0, reason: WithheldReason | undefined;
  for (const [space, delivery] of delivered) {
    for (const [source, pointers] of delivery.sources) sources.set(source, [...sources.get(source) ?? [], ...pointers]);
    for (const [source, grouped] of delivery.rows ?? []) rows.set(source, [...rows.get(source) ?? [], ...grouped]);
    for (const source of delivery.consulted ?? [space]) consulted.add(source);
    count += delivery.count;
    withheld += delivery.withheld;
    reason ??= delivery.withheldReason;
  }
  return {
    delivered: true, result: body(given), count, withheld, sources, rows, consulted: [...consulted].sort(),
    // Neither a Note passed over nor a Space withheld is told: the counts are the person's card's alone.
    ...(withheld > 0 && { withheldReason: reason ?? "source_not_released", untold: withheld }),
    modelSpaces: given.map(space => ({ space_id: space.space_id, count: space.items.length })),
    notesSearch: coverage,
  };
}

/** Room left for a retried search's own Space names and marks. */
const RETRY_SLACK = 256;

const size = (value: unknown) => JSON.stringify(value).length;
