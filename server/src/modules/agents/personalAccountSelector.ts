import { createHmac, hkdfSync } from "node:crypto";
import { z } from "zod";
import {
  NOTES_SEARCH_MAX_LIMIT,
  NOTES_SEARCH_MAX_Q,
  PERSON_READ_CATALOG,
  PersonalAccountReadRequestSchema,
  type PersonalAccountReadRequest,
} from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { stableJsonStringify } from "../evolution/hash.js";
import { loadOrCreateModelProviderApiKeyMasterKey } from "../providers/secretRefCrypto.js";
import { redactSecretPatterns } from "../runs/evidenceRedaction.js";
import { HttpError } from "../routeUtils/common.js";

/**
 * A personal account read's selector identity. A receipt keeps its selector (`account_read`) as Run evidence, which
 * the evidence redaction may have changed (`sanitizeEvidenceJson`): `q=token=Volunteer` and `q=token=Organizer` are
 * both stored as `[REDACTED_SECRET]`. So a card and the reads it deduplicates against are identified by a key of the
 * selector as the read received it, normalized (sorted keys; an empty `params` or `query` is the absent one, as the read
 * treats it) and keyed with the instance's master key (HKDF, as Gmail cursors are): stable across calls, never the
 * selector itself, and not a digest anyone without that key can enumerate. It is internal audit, never served
 * (`INTERNAL_RUN_EVENT_METADATA`).
 */
export type SelectorKeyer = (selection: PersonalAccountReadRequest) => string;

export async function selectorKeyer(config: ServerConfig): Promise<SelectorKeyer> {
  const masterKey = await loadOrCreateModelProviderApiKeyMasterKey(config.rainverHome);
  const key = Buffer.from(hkdfSync("sha256", masterKey, Buffer.alloc(0), "personal-account-selector-v1", 32));
  // Hex: no character a redaction pattern matches (`sk-…`), so the stored key survives `sanitizeEvidenceJson` unchanged.
  return selection => createHmac("sha256", key).update(stableJsonStringify(normalized(selection)), "utf8").digest("hex");
}

function normalized(selection: PersonalAccountReadRequest): PersonalAccountReadRequest {
  if (selection.kind !== "entry") return selection;
  const { params, query, ...rest } = selection;
  return {
    ...rest,
    ...(params && Object.keys(params).length > 0 && { params }),
    ...(query && Object.keys(query).length > 0 && { query }),
  };
}

/** Each read's path parameters, as its route names them (`PERSON_READ_CATALOG`): the only params its read is given. */
const PATH_PARAMS: ReadonlyMap<string, ReadonlySet<string>> = new Map(PERSON_READ_CATALOG.map(entry =>
  [entry.id, new Set([...entry.route.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1]!))]));

/**
 * A name the evidence redaction would rewrite were it a value (`ghp_…`, `npm_…`): credential-shaped text, which no
 * read declares as a parameter. The same patterns as the receipt's values (`redactSecretPatterns`), applied to names.
 */
const secretShapedName = (name: string) => redactSecretPatterns(name) !== name;

const plain = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/**
 * The selector an account read runs with, keys and keeps (its receipt's `account_read`): an entry's `params` limited to
 * the path parameters its route names — the browser route is given no other, so the read is unchanged — and a `query`
 * whose name is credential-shaped refused, as no read declares one. A name the caller made up is then never stored,
 * served in a Run's trace or I/O, echoed on the card or to the model, or announced.
 */
export function admittedSelection(selection: PersonalAccountReadRequest): PersonalAccountReadRequest {
  if (selection.kind !== "entry") return selection;
  if (Object.keys(selection.query ?? {}).some(secretShapedName)) {
    throw new HttpError(422, "A query parameter name is not one this read accepts; use the names its catalog entry lists.");
  }
  const { params, ...rest } = selection;
  const declared = PATH_PARAMS.get(selection.read);
  const kept = Object.entries(params ?? {}).filter(([name]) => declared?.has(name));
  return { ...rest, ...(kept.length > 0 && { params: Object.fromEntries(kept) }) };
}

/**
 * A stored selector as a reader may be shown it — a Run's trace and I/O (`runEventToOut`) and the person's card — and as
 * an older receipt is identified and read again: `params` limited to the read's path parameters, and a credential-shaped
 * `query` name, which a receipt from before names were admitted (`admittedSelection`) may hold, replaced by the
 * redaction marker, so its card is shown unavailable rather than read again (`selectorRedacted`). Anything that is not
 * an entry selector is returned as it is.
 */
export function publicAccountSelection<T>(selection: T): T {
  const entry = plain(selection);
  if (!entry || entry.kind !== "entry") return selection;
  const declared = typeof entry.read === "string" ? PATH_PARAMS.get(entry.read) : undefined;
  const { params, query, ...rest } = entry;
  const kept = Object.entries(plain(params) ?? {}).filter(([name]) => declared?.has(name));
  const named = Object.entries(plain(query) ?? {}).map(([name, value]) => [secretShapedName(name) ? "[REDACTED_SECRET]" : name, value] as const);
  return {
    ...rest,
    ...(kept.length > 0 && { params: Object.fromEntries(kept) }),
    ...(named.length > 0 && { query: Object.fromEntries(named) }),
  } as T;
}

/**
 * A stored selector as it is identified and read again: the params its route does not name dropped first — no read uses
 * them, and the evidence redaction may have made one longer than any value admitted (`token=…` becomes the marker) — and
 * only what is kept then validated. `null` when the kept part is not a selector a read accepts.
 */
export function storedAccountSelection(selection: unknown): PersonalAccountReadRequest | null {
  const parsed = PersonalAccountReadRequestSchema.safeParse(declaredParamsOnly(selection));
  return parsed.success ? parsed.data : null;
}

/**
 * A trusted receipt's stored selector as its card shows it, never as anything is read again: `storedAccountSelection`,
 * or else a Notes search whose stored `q` the evidence redaction made longer than any search accepts (a marker standing
 * for a few characters: 248 characters can be stored as 258). Such a selector is redacted (`selectorRedacted`), so its
 * card is shown from its receipt alone (`search_unavailable: "query"`) and its `q` is never searched; the request schema
 * the model's call is checked by is unchanged. Bounded by what a redaction can make of an accepted `q`: every match
 * becomes one marker, so no stored `q` is longer than the longest accepted one with each character a marker.
 */
export function displayAccountSelection(selection: unknown): PersonalAccountReadRequest | null {
  const kept = storedAccountSelection(selection);
  if (kept || !selectorRedacted(selection)) return kept;
  const parsed = RedactedNotesSearchDisplaySchema.safeParse(selection);
  return parsed.success ? parsed.data : null;
}

const REDACTION_MARKER = "[REDACTED_SECRET]";
/** The longest `q` a redaction can store of an accepted Notes search (`displayAccountSelection`). */
export const REDACTED_NOTES_SEARCH_MAX_Q = NOTES_SEARCH_MAX_Q * REDACTION_MARKER.length;
const RedactedNotesSearchDisplaySchema = z.object({
  kind: z.literal("notes_search"),
  q: z.string().min(1).max(REDACTED_NOTES_SEARCH_MAX_Q).refine(q => q.includes(REDACTION_MARKER)),
  limit: z.number().int().min(1).max(NOTES_SEARCH_MAX_LIMIT).optional(),
}).strict();

function declaredParamsOnly(selection: unknown): unknown {
  const entry = plain(selection);
  const params = plain(entry?.params);
  // Not an entry, or params that are not an object: left for validation to judge as stored.
  if (!entry || entry.kind !== "entry" || !params) return selection;
  const declared = typeof entry.read === "string" ? PATH_PARAMS.get(entry.read) : undefined;
  const { params: _dropped, ...rest } = entry;
  const kept = Object.entries(params).filter(([name]) => declared?.has(name));
  return { ...rest, ...(kept.length > 0 && { params: Object.fromEntries(kept) }) };
}

/**
 * The identity of a stored receipt: its recorded key, or — for a receipt written before keys were kept — the key of its
 * stored selector as it is read again (`storedAccountSelection`, `publicAccountSelection`). Such a receipt still matches
 * the same selector read now. One whose stored selector was redacted, or holds a credential-shaped name, matches no read:
 * what it read is not kept, and a call whose literal selector happens to equal the redacted form is another read. `null`
 * then; its card is shown on its own, without a re-read (`selectorRedacted`).
 *
 * A key recorded before params were admitted (`admittedSelection`) also covers params its route does not name, which no
 * read uses: the same read called now is keyed without them. Such a receipt is identified as the read now keys it —
 * the key of its stored selector without those params — only when what that key covers is kept exactly: no redaction
 * marker left in it, and valid as it is kept (a dropped param, however the redaction changed it, does not matter).
 * Otherwise its recorded key stands, which no call keyed now can equal (a call's key never covers an undeclared param),
 * so it matches only receipts of its own original.
 */
export function receiptSelectorKey(keyOf: SelectorKeyer, stored: { key: unknown; selection: unknown }): string | null {
  const kept = storedAccountSelection(stored.selection);
  if (typeof stored.key === "string" && /^[0-9a-f]{64}$/.test(stored.key)) {
    if (!kept || !undeclaredParams(stored.selection)) return stored.key;
    const selection = publicAccountSelection(kept);
    return selectorRedacted(selection) ? stored.key : keyOf(selection);
  }
  if (!kept) return null;
  const selection = publicAccountSelection(kept);
  return selectorRedacted(selection) ? null : keyOf(selection);
}

/** Whether a stored entry selector holds a param its route does not name (`PATH_PARAMS`): one stored before params were admitted. */
function undeclaredParams(selection: unknown): boolean {
  const entry = plain(selection);
  if (!entry || entry.kind !== "entry") return false;
  const declared = typeof entry.read === "string" ? PATH_PARAMS.get(entry.read) : undefined;
  return Object.keys(plain(entry.params) ?? {}).some(name => !declared?.has(name));
}

/**
 * Whether a stored selector is the redacted form of what the read received. Redaction leaves its marker in every value
 * (or name, `publicAccountSelection`) it changes, and the original is deliberately not kept anywhere (no authorization
 * exists to retain a secret-shaped selector), so such a card cannot be read again: it is shown as unavailable rather
 * than re-read with the marker. A selector that literally contains a marker is treated the same way: conservative,
 * never a wrong re-read.
 */
export function selectorRedacted(selection: unknown): boolean {
  return /\[REDACTED_(?:SECRET|EVIDENCE_FIELD)\]/.test(JSON.stringify(selection) ?? "");
}
