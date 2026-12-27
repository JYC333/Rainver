import type { Queryable } from "../routeUtils/common.js";
import { isRecord } from "../routeUtils/values.js";
import {
  BY_RUN, LEGACY, LEGACY_UNTIL, NOTES_SEARCH_ISOLATED, NOTES_SEARCH_ISOLATION, NOTES_SEARCH_PROCESSED,
  RECEIVED, RUN_SOURCES, UNATTRIBUTED, byRun, legacyEvidence, legacyUnattributedUnprocessed, notesSearchProcessed, runSources,
} from "./modelOutputRelease.js";

/**
 * The Session key holding, per non-Personal Space in the retained list, the Projects
 * and Rooms the person read there when its rows reached the model, by grant
 * generation, and the Room-backed Runs those rows came from
 * (`pinReaderAuthority`). A resume rechecks each is still read under the same
 * grant: a Room or Project revocation, even one followed by a re-grant,
 * retires the vendor session holding its rows, as a Space revocation does.
 */
export const AUTHORITY = "personal_model_context_authority";

/** An authority entry no grant can match: the retained rows of its Space are never resumed. */
export const UNVERIFIABLE_AUTHORITY = { unverifiable: true } as const;

/**
 * The Session key holding, per Space in the retained list (the Personal Space
 * too), the Source dependencies of the rows its model context received there
 * (`SourceDependencies`: each connection by revision, the rest of their
 * lineage, the destinations they went to). A resume rechecks them as a release
 * would (`sourceDependenciesHeld`). A Space retained without one — rows
 * received before they were kept — is never resumed: nothing fills it in.
 */
export const SOURCES = "personal_model_context_source_dependencies";

/**
 * The Session key listing the Runs whose model content the vendor session holding the retained list carries: each
 * Run that read into it, was bound resuming it or was given history in it, with their lineage (`RUN_LINEAGE`). A
 * retirement empties it with the list (`cleared`), so a resume is judged by what the current vendor session inherited,
 * never by a Run whose session was retired. Absent (kept before it was) or malformed, it stands for every Run the
 * Session records (`sessionRuns`) while the list holds anything.
 */
export const RETAINED_RUNS = "personal_model_context_retained_runs";

/**
 * The shared lineage node (`RUN_LINEAGE` key `retained:<n>`) standing for every Run the retained list holds now: the
 * node the list was last taken as plus the Runs added to it since. A Run that resumes the vendor session, or continues
 * a list kept before the current version, names that one node rather than copying the list, so the record grows with
 * each Run and edge, not with each Run times the list (`extendLineage`). Removed with the list when the session is
 * retired (`cleared`); its nodes stay, as history references them. Absent while the list is empty, or for a list kept
 * before it was: the first change then takes the whole list as its node. Trusted only while its node stands for exactly
 * the list (`retainedHead`): an earlier server version resets or extends the list but keeps this key it does not know.
 */
export const RETAINED_HEAD = "personal_model_context_retained_head";

/**
 * The launches (`run_attempts.launch_id`) of a `LEGACY` Session bound under
 * the current version (`adoptLaunchContext`): their model context is recorded
 * in full, so what they wrote is judged by their Run's record. A launch, not
 * a Run: a Supervisor retry keeps the Run's id, and text an earlier attempt's
 * launch wrote before the version stays out though a later launch of the same
 * Run is verified. A stored fact, never a time compared across the
 * application's and the database's clocks.
 */
export const VERIFIED = "personal_model_context_verified_launches";

/** An earlier revision's verified Runs: a Run id says nothing of which launch wrote a record, so it verifies nothing. */
export const VERIFIED_RUNS = "personal_model_context_verified_runs";

/**
 * The attribution version the Session's per-Run record is kept under. From
 * version 2 every Run that continues a retained context is attributed its
 * Spaces when its launch is bound; version 3 judges earlier replies by the
 * launches verified at their bind (`VERIFIED`) rather than by a time boundary.
 * A Session with content (`legacyEvidence`) and no version 3 cannot say of
 * any reply so far that it is free of a Space; its first write under version
 * 3 marks it `LEGACY` (`markCurrent`).
 */
export const VERSION = "personal_model_context_version";

export const CURRENT_VERSION = 3;

export type Meta = Record<string, unknown>;

/** A list of Space ids as recorded; anything else (another type, a non-string element) was not written by this module. */
export const idList = (value: unknown) => Array.isArray(value) && value.every(id => typeof id === "string");
/**
 * A retained list or per-Run record present in a form this module never
 * writes: its rows cannot be attributed, so it counts as unattributed
 * content rather than as no content (as `PERSONAL_CONTEXT_MARKED_SQL` counts it).
 */
export const malformedReceived = (meta: Meta | undefined) => meta?.[RECEIVED] !== undefined && !idList(meta[RECEIVED]);
export const malformedByRun = (meta: Meta | undefined) => meta?.[BY_RUN] !== undefined && !isRecord(meta[BY_RUN]);
/** Recorded before the current attribution version: no reply so far can be shown free of a Space. */
export function legacyAttribution(meta: Meta) {
  return meta[VERSION] !== CURRENT_VERSION && legacyEvidence(meta);
}

/**
 * The metadata with its earlier states marked, before any write changes it.
 * Rows received before sources were recorded (`personal_web_retrieval` with
 * no list, or a list that is not an array) are unattributed. A Session with
 * content first written under the current version is `LEGACY`: from then on
 * only records of launches verified at their bind are history.
 */
export function markCurrent(meta: Meta): Meta {
  const next: Meta = { ...meta };
  delete next[VERIFIED_RUNS];
  if ((next.personal_web_retrieval === true && !Array.isArray(next[RECEIVED])) || malformedReceived(next)) next[UNATTRIBUTED] = true;
  // Unattributed rows mark the Session `LEGACY` under any version, so clearing the retained list
  // (`cleared`, which drops the unattributed flag with the list) never lets the replies so far back into history.
  if (next[UNATTRIBUTED] === true) {
    if (next[LEGACY] !== true) Object.assign(next, { [LEGACY]: true, [VERIFIED]: [] });
    else if (!idList(next[VERIFIED])) next[VERIFIED] = [];
  }
  // A per-Run record that is not a record names no Run: every reply so far stays out, as before the version.
  if (malformedByRun(next)) Object.assign(next, { [LEGACY]: true, [VERIFIED]: [], [BY_RUN]: {}, [UNATTRIBUTED]: true });
  if (next[VERSION] !== CURRENT_VERSION) {
    if (legacyEvidence(meta)) Object.assign(next, { [LEGACY]: true, [VERIFIED]: [], [BY_RUN]: byRun(next) });
    delete next[LEGACY_UNTIL];
    next[VERSION] = CURRENT_VERSION;
  }
  return markMissingRunSources(next);
}

/**
 * A Run attributed a Space whose per-Run Source record for it is missing (its
 * replies were recorded before per-Run Sources were kept): the absence is
 * stored as unverifiable before anything else is written. A Supervisor retry
 * keeps the Run's id, so what a later launch of the same Run reads would
 * otherwise fill the record in (`extendRunSources`) and give back the text an
 * earlier launch wrote from content nobody recorded. A record in a form this
 * module never writes is left as it is; it withholds the Run already.
 */
function markMissingRunSources(meta: Meta): Meta {
  const all = { ...runSources(meta) };
  let changed = false;
  for (const [runId, spaces] of Object.entries(byRun(meta))) {
    if (!idList(spaces) || !(spaces as string[]).length) continue;
    const entry = all[runId];
    if (entry !== undefined && !isRecord(entry)) continue;
    const record: Record<string, unknown> = isRecord(entry) ? { ...entry } : {};
    const missing = (spaces as string[]).filter(spaceId => record[spaceId] === undefined);
    if (!missing.length) continue;
    for (const spaceId of missing) record[spaceId] = UNVERIFIABLE_AUTHORITY;
    all[runId] = record;
    changed = true;
  }
  return changed ? { ...meta, [RUN_SOURCES]: all } : meta;
}

/** No vendor session holds the retained list any more: it starts empty. Unattributed rows already made the Session `LEGACY`. */
export function cleared(meta: Meta): Meta {
  const next: Meta = { ...meta, [RECEIVED]: [], [BY_RUN]: byRun(meta), [RETAINED_RUNS]: [] };
  delete next[RETAINED_HEAD];
  delete next[UNATTRIBUTED];
  delete next[AUTHORITY];
  delete next[SOURCES];
  return next;
}

/**
 * Changes one Session's model-context state under its row lock. The caller's
 * transaction keeps the lock (the personal Assistant's lock taken first,
 * `lockPersonalAssistant`).
 */
export async function changeContext(db: Queryable, sessionId: string, change: (meta: Meta) => Meta) {
  const row = (await db.query<{ meta: Meta | null; space_id: string }>(
    "SELECT metadata_json AS meta,space_id FROM sessions WHERE id=$1 FOR UPDATE", [sessionId],
  )).rows[0];
  if (!row) return;
  const meta = row.meta ?? {};
  // An earlier build's unattributed receipt not yet processed (`legacyUnattributedUnprocessed`) is marked unattributed before
  // anything else is written, with the receipts processed recorded on the Session: a retirement clears the flag with the
  // list, and the mark keeps those receipts from isolating it again — but not one an earlier build's writer appends
  // since. The Session becomes `LEGACY` with no verified launch: one verified before (a Session already `LEGACY`, or one
  // an earlier isolation marked and retired keeping its launches) may have carried the untracked result, so
  // none of its replies so far is history after the retirement either; only launches bound from now on are verified.
  // A range kept in the interim mark (`NOTES_SEARCH_INTERIM`) moves to the current form, isolating nothing.
  const processed = await legacyUnattributedUnprocessed(db, meta, { sessionId, spaceId: row.space_id });
  const kept = processed ? null : notesSearchProcessed(meta);
  const next = change(processed ? {
    ...meta, [UNATTRIBUTED]: true, [LEGACY]: true, [VERIFIED]: [],
    [NOTES_SEARCH_ISOLATED]: NOTES_SEARCH_ISOLATION, [NOTES_SEARCH_PROCESSED]: processed,
  } : kept && meta[NOTES_SEARCH_ISOLATED] !== NOTES_SEARCH_ISOLATION ? {
    ...meta, [NOTES_SEARCH_ISOLATED]: NOTES_SEARCH_ISOLATION, [NOTES_SEARCH_PROCESSED]: Object.fromEntries(kept),
  } : meta);
  if (JSON.stringify(next) !== JSON.stringify(meta)) {
    await db.query("UPDATE sessions SET metadata_json=$2::jsonb WHERE id=$1", [sessionId, JSON.stringify(next)]);
  }
}

/**
 * Clears the retained list after its vendor session was retired; replies so far
 * that may carry unattributed rows stay out of history, and the per-Run record
 * is kept for history.
 */
export async function clearRetainedContext(db: Queryable, sessionId: string) {
  await changeContext(db, sessionId, meta => cleared(markCurrent(meta)));
}
