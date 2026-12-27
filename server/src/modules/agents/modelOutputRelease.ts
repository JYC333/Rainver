import { PERSONAL_ACCOUNT_READ_ACTION } from "@rainver/protocol";
import { isHardTerminalRunStatus } from "../runs/orchestrationResults.js";
import type { Queryable } from "../routeUtils/common.js";
import { isRecord } from "../routeUtils/values.js";

type Meta = Record<string, unknown>;

/** The Session key listing the Spaces whose rows entered the Assistant's retained model context. */
export const RECEIVED = "personal_model_context_sources";

/** The Session key mapping each Run to the Spaces whose rows reached its model, for history replay. */
export const BY_RUN = "personal_model_context_runs";

/**
 * The Session key holding, per Run and per Space its record names, the Source
 * dependencies of what reached that Run's model (`SourceDependencies`): what
 * it read itself, what a resumed context it continued held, and what earlier
 * replies given back to it as history carried. A reply drawing on the
 * Personal Space is given back as history only while all of it is released
 * again to the person, the receiving Run's Agent and its launch's destination
 * (`personalHistoryWithheld`). History outlives the vendor session, so a
 * retirement never clears it; a Run recorded without one (before it was kept)
 * stays out of history, and nothing fills it in.
 */
export const RUN_SOURCES = "personal_model_context_run_source_dependencies";

/**
 * Set when the retained model context may hold account rows with no recorded
 * source: a Session that received them before sources were recorded (it has
 * `personal_web_retrieval` but no `personal_model_context_sources` list).
 */
export const UNATTRIBUTED = "personal_model_context_unattributed";

/** An earlier version's time boundary (application and database clocks compared). Read only as evidence of content. */
export const LEGACY_UNTIL = "personal_model_context_unattributed_until";

/**
 * Set when the Session received content before the current attribution
 * version: none of its replies so far has a record it can be judged by, so
 * only records written by launches in `VERIFIED` are history from then on.
 */
export const LEGACY = "personal_model_context_legacy";

export const byRun = (meta: Meta) => isRecord(meta[BY_RUN]) ? meta[BY_RUN] as Record<string, unknown> : {};

/** A key present with anything but its empty form: an empty list or record is what a reset of a clean Session leaves. */
const filled = (value: unknown, empty: "array" | "object") =>
  value !== undefined && !(empty === "array" ? Array.isArray(value) && value.length === 0 : isRecord(value) && !Object.keys(value).length);

/**
 * Whether the Session's model context ever received account or search
 * content, by any marker on its own (as `PERSONAL_CONTEXT_MARKED_SQL`). The
 * empty list and record an earlier reset left on a Session that never read
 * anything are not evidence: its replies stay history and WeChat continues it.
 */
export function legacyEvidence(meta: Meta) {
  return meta.personal_web_retrieval === true || filled(meta[RECEIVED], "array") || filled(meta[BY_RUN], "object")
    || meta[UNATTRIBUTED] === true || meta[LEGACY_UNTIL] !== undefined || meta[LEGACY] === true;
}

export const runSources = (meta: Meta) => isRecord(meta[RUN_SOURCES]) ? meta[RUN_SOURCES] as Record<string, unknown> : {};

/** Every Run a Session's records name (`BY_RUN`, `RUN_SOURCES`). */
export const sessionRuns = (meta: Meta) => [...new Set([...Object.keys(byRun(meta)), ...Object.keys(runSources(meta))])].sort();

export const personalReply = (run: { model_override_json?: unknown }) =>
  (run.model_override_json as { wechat_personal_reply?: unknown } | null)?.wechat_personal_reply === true;

/**
 * How a Notes search (`personal.account.read` kind `notes_search`, `personalNotesSearch.ts`) chose and kept what it
 * searched, named on its receipt (`NOTES_SEARCH_PROJECTION_KEY`): a Space took one of its places only once its gate let
 * its rows reach the model, the Spaces it searched were kept on the receipt for the card alone, and nothing of a Space
 * it did not search — not even how many — was told to the model.
 */
export const NOTES_SEARCH_PROJECTION = 1;
export const NOTES_SEARCH_PROJECTION_KEY = "notes_search_projection";
/**
 * A Notes search too large to give that recorded the Spaces it was measured on (`notesSearchDelivery`'s `dependsOn`),
 * named on its receipt (`NOTES_SEARCH_WITHHOLDING_KEY`). An earlier build's withholding told the model its reason and
 * any limit with no Space recorded, under the same projection: without this mark it is judged unattributed.
 */
export const NOTES_SEARCH_WITHHOLDING = 1;
export const NOTES_SEARCH_WITHHOLDING_KEY = "notes_search_withholding";
/**
 * The account reads whose model page scans only the Spaces whose rows the model may receive (`PersonReadEntry.modelSpaces`).
 */
export const ACCOUNT_SCAN_READS: readonly string[] = ["agents.mine", "tasks.mine"];
/**
 * How an account read's model page (`ACCOUNT_SCAN_READS`) is attributed, named on its receipt (`ACCOUNT_SCAN_PROJECTION_KEY`):
 * every Space it scanned is recorded as consulted, an empty page and a page whose rows came from some of them alike
 * (`entryDelivery`'s `scanned`). An earlier build recorded none of them unless every Space the person read could reach
 * the model — one Space's switch off, and an empty page recorded nothing, a page with rows only the Spaces of its rows —
 * though the page told the model what the open Spaces it scanned held. Its receipt keeps neither the Spaces it scanned
 * nor which of the person's Spaces were open then, so its scan cannot be restored: it isolates its Session as an earlier
 * build's Notes search does (`legacyUnattributedFrom`).
 */
export const ACCOUNT_SCAN_PROJECTION = 1;
export const ACCOUNT_SCAN_PROJECTION_KEY = "account_scan_projection";
/** These reads can offer a row by ID when even a page of one is too large. */
export const ROW_PASSAGE_READS: Readonly<Record<string, string>> = {
  "sessions.messages": "message_id",
  "reader.documents.annotations": "annotation_id",
};
export const ROW_HINT_PROJECTION = 1;
export const ROW_HINT_PROJECTION_KEY = "row_hint_projection";

const rowPassageSelector = (event: string) =>
  `CASE ${event}.metadata_json->'account_read'->>'read'
      ${Object.entries(ROW_PASSAGE_READS).map(([read, id]) => `WHEN '${read}' THEN '${id}'`).join(" ")}
    END`;
/**
 * Set on a Session once its earlier-build receipts (`legacyUnattributedSql`) marked it unattributed: the
 * JSON number `NOTES_SEARCH_ISOLATION`, the form the build before judges isolated and leaves as it is, with the receipts
 * processed kept beside it under `NOTES_SEARCH_PROCESSED` — so a server of that build sharing the database neither
 * isolates the Session again for them nor overwrites the range. The range names for each Run the last such receipt
 * processed, by the Run's own event order (`run_events.event_index`, given under the Run's event lock as one past its
 * last). A receipt outside it — on a Run it does not name, or later in one it names — was appended since, by an earlier
 * build's writer sharing the database: it isolates the Session again, once. Row-ID hints use a separate `row_hint:`
 * range for each Run. A mark naming no valid range (`true`, or
 * `2` as the build before writes it, keeping none) or in any other form is evidence on its own: the Session is isolated
 * again once and its range recorded. The interim form `{ version: 3, through }` (`NOTES_SEARCH_INTERIM`) held its range
 * in the mark, written the same way: that range counts as processed and moves to the current form at the next change.
 */
export const NOTES_SEARCH_ISOLATED = "personal_model_context_notes_search_isolated";
export const NOTES_SEARCH_ISOLATION = 2;
export const NOTES_SEARCH_PROCESSED = "personal_model_context_notes_search_processed";
const NOTES_SEARCH_INTERIM = 3;

/** A processed range: a record of Runs to non-negative event indexes; null in any other form. */
function processedRange(value: unknown): Map<string, number> | null {
  if (!isRecord(value)) return null;
  const through = Object.entries(value);
  return through.every(([, index]) => Number.isSafeInteger(index) && (index as number) >= 0)
    ? new Map(through as Array<[string, number]>) : null;
}

/**
 * The receipts the Session's isolation processed, by Run: the current mark's range, or the interim mark's with any
 * current range kept beside it (each was written with an isolation covering it, so both hold). Null for no mark, or a
 * mark naming no valid range.
 */
export function notesSearchProcessed(meta: Meta | undefined): Map<string, number> | null {
  const mark = meta?.[NOTES_SEARCH_ISOLATED];
  if (mark === NOTES_SEARCH_ISOLATION) return processedRange(meta?.[NOTES_SEARCH_PROCESSED]);
  if (!isRecord(mark) || mark.version !== NOTES_SEARCH_INTERIM) return null;
  const interim = processedRange(mark.through);
  if (!interim) return null;
  for (const [runId, index] of processedRange(meta?.[NOTES_SEARCH_PROCESSED]) ?? []) interim.set(runId, Math.max(index, interim.get(runId) ?? -1));
  return interim;
}

/**
 * SQL: whether a Run of this Session has a trusted receipt of a Notes search delivered by an earlier build (the formal
 * account read's own completion event, not withheld — its delivery anything but the JSON `false` — without
 * `NOTES_SEARCH_PROJECTION_KEY` at the JSON number `NOTES_SEARCH_PROJECTION`; a mark in any other form, null, a string,
 * a boolean or another version, attributes nothing). That build told the model how many disclosed Spaces it left
 * unsearched, counted before their gates — a Team whose model egress or disclosure had ended among them — even when it
 * gave no Space at all (count 0), and recorded that count under no Space. Its receipt does not keep the count or the
 * Spaces it stood for, so nothing can say which Spaces it drew on: the Session is treated as holding rows with no
 * recorded source (`UNATTRIBUTED`) — never resumed, its replies so far out of history, WeChat not continuing it — and no
 * scope is assumed for it. So is an earlier build's Notes search withheld as too large without
 * `NOTES_SEARCH_WITHHOLDING_KEY` at the JSON number `NOTES_SEARCH_WITHHOLDING`, with or without a projection or a limit:
 * it told the model of Spaces it recorded none of — and a mark in any other form attributes nothing. A failed call, a
 * withholding for another reason, and a current receipt keep their contract.
 *
 * So is an earlier build's delivered page of an account read that scans the open Spaces (`ACCOUNT_SCAN_READS`) without
 * `ACCOUNT_SCAN_PROJECTION_KEY` at the JSON number `ACCOUNT_SCAN_PROJECTION`, rows or none: what it scanned cannot be
 * restored. A refusal, a withholding and a failed call of such a read gave the model no page, and keep their contract.
 *
 * An earlier build's too-large list with no smaller limit or row selector may have offered an unpinned row ID.
 * The receipt alone cannot distinguish an offer from a plain withholding; isolate such receipts without the current
 * projection. Track these receipts separately so an already processed Notes search in the same Run cannot cover them.
 */
function legacyUnattributedFrom(session: string, space: string) {
  return `FROM runs nsr JOIN run_events nse ON nse.run_id=nsr.id AND nse.space_id=nsr.space_id
    WHERE nsr.space_id=${space} AND nsr.session_id=${session} AND nse.event_type='action_completed' AND nse.status='succeeded'
      AND nse.metadata_json->>'action_id'='${PERSONAL_ACCOUNT_READ_ACTION}'
      AND ((nse.metadata_json->'account_read'->>'kind'='notes_search'
        AND ((COALESCE(nse.metadata_json->'model_delivery'->'delivered', 'null'::jsonb) IS DISTINCT FROM 'false'::jsonb
            AND COALESCE(nse.metadata_json->'${NOTES_SEARCH_PROJECTION_KEY}', 'null'::jsonb) IS DISTINCT FROM to_jsonb(${NOTES_SEARCH_PROJECTION}::int))
          OR (nse.metadata_json->'model_delivery'->>'delivered'='false' AND nse.metadata_json->'model_delivery'->>'reason'='too_large'
            AND COALESCE(nse.metadata_json->'${NOTES_SEARCH_WITHHOLDING_KEY}', 'null'::jsonb) IS DISTINCT FROM to_jsonb(${NOTES_SEARCH_WITHHOLDING}::int))))
      OR (nse.metadata_json->'account_read'->>'kind'='entry'
        AND nse.metadata_json->'account_read'->>'read' IN (${ACCOUNT_SCAN_READS.map(read => `'${read}'`).join(",")})
        AND nse.metadata_json->'model_delivery'->'delivered'='true'::jsonb
        AND COALESCE(nse.metadata_json->'model_delivery'->'refused', 'null'::jsonb) IS DISTINCT FROM 'true'::jsonb
        AND COALESCE(nse.metadata_json->'${ACCOUNT_SCAN_PROJECTION_KEY}', 'null'::jsonb) IS DISTINCT FROM to_jsonb(${ACCOUNT_SCAN_PROJECTION}::int))
      OR (nse.metadata_json->'account_read'->>'kind'='entry'
        AND (${rowPassageSelector("nse")}) IS NOT NULL
        AND COALESCE(nse.metadata_json->'account_read'->'query'->>(${rowPassageSelector("nse")}), '')=''
        AND nse.metadata_json->'model_delivery'->>'delivered'='false'
        AND nse.metadata_json->'model_delivery'->>'reason'='too_large'
        AND nse.metadata_json->'model_delivery'->>'retry_limit' IS NULL
        AND COALESCE(nse.metadata_json->'${ROW_HINT_PROJECTION_KEY}', 'null'::jsonb) IS DISTINCT FROM to_jsonb(${ROW_HINT_PROJECTION}::int)))`;
}

function legacyUnattributedSql(session: string, space: string) {
  return `EXISTS (SELECT 1 ${legacyUnattributedFrom(session, space)})`;
}

/**
 * When this Session holds an earlier build's unattributed receipt (`legacyUnattributedSql`) its isolation mark has not processed
 * (`NOTES_SEARCH_ISOLATED`), the range to mark it with: every such receipt seen now, by Run, with the range processed
 * before. Null when there is none: a receipt already processed never isolates it again. A mark in an earlier or unknown
 * form is evidence of an earlier isolation on its own. A judgement counts the Session as unattributed while this is not null,
 * and the next change of the record marks it so (`changeContext`), once.
 */
export async function legacyUnattributedUnprocessed(
  db: Queryable, meta: Meta | undefined, session: { sessionId: string; spaceId: string },
): Promise<Record<string, number> | null> {
  const processed = notesSearchProcessed(meta);
  const { rows } = await db.query<{ range_key: string; through: number }>(
    `SELECT CASE WHEN (${rowPassageSelector("nse")}) IS NOT NULL THEN 'row_hint:' || nse.run_id ELSE nse.run_id END AS range_key,
            MAX(nse.event_index)::int AS through ${legacyUnattributedFrom("$1", "$2")} GROUP BY 1`,
    [session.sessionId, session.spaceId],
  );
  const unprocessed = processed ? rows.some(row => row.through > (processed.get(row.range_key) ?? -1))
    : meta?.[NOTES_SEARCH_ISOLATED] !== undefined || rows.length > 0;
  if (!unprocessed) return null;
  const through: Record<string, number> = Object.fromEntries(processed ?? []);
  for (const row of rows) through[row.range_key] = Math.max(row.through, through[row.range_key] ?? -1);
  return through;
}

export async function legacyUnattributedUnmarked(db: Queryable, meta: Meta | undefined, session: { sessionId: string; spaceId: string }) {
  return await legacyUnattributedUnprocessed(db, meta, session) !== null;
}

/**
 * SQL over `sessions.metadata_json`: whether any marker says the Assistant's
 * model context received account or search content. WeChat neither continues
 * such a Session nor sends its replies; each marker counts on its own, as
 * `legacyEvidence` judges it: a list or record key present with anything but
 * its empty form (a value of another type included) is content.
 */
export const PERSONAL_CONTEXT_MARKED_SQL = `COALESCE(metadata_json->'personal_web_retrieval'='true'::jsonb
  OR (metadata_json ? '${RECEIVED}' AND metadata_json->'${RECEIVED}'<>'[]'::jsonb)
  OR metadata_json->'${UNATTRIBUTED}'='true'::jsonb
  OR (metadata_json ? '${BY_RUN}' AND metadata_json->'${BY_RUN}'<>'{}'::jsonb)
  OR metadata_json ? '${LEGACY_UNTIL}'
  OR metadata_json->'${LEGACY}'='true'::jsonb
  OR ${legacyUnattributedSql("sessions.id", "sessions.space_id")}, false)`;

/**
 * A derivative of a Run's body has neither the producing launch's proof
 * nor the history channel's current Personal Space check and receipt.
 * Release clean outputs only. Inspect the same attribution markers that
 * history uses, without treating the copy's Space as its original input.
 */
export async function releasableModelOutputRuns(
  db: Queryable, spaceId: string, ids: readonly string[],
): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { rows } = await db.query<{ id: string; space_id: string; session_id: string | null; model_override_json: unknown; status: string; meta: Meta | null; user_id: string | null }>(
    `SELECT r.id,r.space_id,r.session_id,r.model_override_json,r.status,s.metadata_json AS meta,s.user_id
       FROM runs r LEFT JOIN sessions s ON s.id=r.session_id AND s.space_id=r.space_id
      WHERE r.space_id=$1 AND r.id=ANY($2::varchar[]) AND NOT r.has_context_taint`,
    [spaceId, [...new Set(ids)]],
  );
  const released = new Set<string>();
  for (const run of rows) {
    if (Object.hasOwn(run.meta?.scoped_note_runs ?? {},run.id) || (run.meta?.scoped_note_context === true && sessionRuns(run.meta).includes(run.id))) continue;
    if (!personalReply(run) && run.meta?.wechat_personal !== true) {
      released.add(run.id);
      continue;
    }
    // An in-flight personal Run can still accumulate inputs. A settled one
    // needs its original Session and attributable output.
    if (!isHardTerminalRunStatus(run.status) || run.meta?.wechat_personal !== true || !run.user_id) continue;
    // Copies do not carry launch attribution. Once the Session has received
    // account content, an absent Run record cannot prove the copy free of it.
    if (!legacyEvidence(run.meta) && !await legacyUnattributedUnmarked(db, run.meta, { sessionId: run.session_id!, spaceId: run.space_id })) released.add(run.id);
  }
  return released;
}
