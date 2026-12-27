import { createHash } from "node:crypto";
import {
  RuntimeSessionConfigOptionSchema,
  type RuntimeAccount,
  type RuntimeSessionConfigOption,
} from "@rainver/protocol";
import { normalizeHostCapabilities } from "../hosts/capabilities.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";

/** Ceiling on reusing canonical options observed from a prior real session when the Host probe is empty. */
export const OBSERVED_SESSION_OPTIONS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Server-only key inside `hosts.capabilities_json`; stripped before any API response leaves the server. */
const COPY_AUTH_CHANGED_KEY = "copy_auth_changed_at";

/** Only runtimes whose untrusted probe directory can fail before reporting models need real-session supplementation. */
const OBSERVED_SESSION_OPTIONS_RUNTIMES = new Set(["acp_cursor"]);

const MAX_OBSERVED_MODEL_CHOICES = 200;
const MAX_WATERMARK_COPIES_PER_RUNTIME = 16;

export interface ObservedSessionLaunchScope {
  host_id: string;
  runtime_key: string;
  installation: string;
  installation_version: string | null;
  runtime_version: string | null;
  copy_generation: string | null;
  /** SHA-256 digest of sorted account identities; never stores raw account identifiers. */
  accounts_hash: string;
  /** Copy auth/version invalidation watermark observed at Run launch. */
  auth_changed_at: string | null;
  /** Launch timestamp (never completion time) so a mid-Run re-login always supersedes it. */
  captured_at: string;
}

interface ObservedSessionConfigStamp {
  host_id: string;
  runtime_key: string;
  installation: string;
  installation_version: string | null;
  runtime_version: string | null;
  copy_generation: string | null;
  accounts_hash: string;
  observed_at: string;
  options: RuntimeSessionConfigOption[];
}

export function supportsObservedSessionOptions(runtimeKey: string): boolean {
  return OBSERVED_SESSION_OPTIONS_RUNTIMES.has(runtimeKey);
}

/** Whether a listed choice names a model, not the runtime's own default. */
export function isSwitchableModelChoiceValue(value: string): boolean {
  return value !== "default" && value !== "default[]";
}

export function hasSelectableModelOptions(options: readonly RuntimeSessionConfigOption[]): boolean {
  return options.some(
    (option) =>
      option.category === "model"
      && option.type === "select"
      && option.options.some((choice) => isSwitchableModelChoiceValue(choice.value)),
  );
}

/**
 * Strips server-only capability metadata before any Host record is returned to
 * HTTP/frontend callers. Server DB readers continue to read the unstripped row.
 */
export function stripServerOnlyHostCapabilities(
  capabilities: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    return capabilities;
  }
  if (!Object.hasOwn(capabilities, COPY_AUTH_CHANGED_KEY) && !Object.hasOwn(capabilities, "managed_plan_boundaries")) return capabilities;
  const { [COPY_AUTH_CHANGED_KEY]: _removed, managed_plan_boundaries: _planBoundaries, ...rest } = capabilities;
  return rest;
}

export function accountsScopeHash(accounts: readonly RuntimeAccount[] | undefined): string {
  if (!accounts?.length) return "";
  const canonical = accounts
    .map((account) => `${account.id}:${account.kind}`)
    .sort()
    .join(",");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Narrow to the single bounded model select option needed by Cursor; never store
 * non-model options, arbitrary descriptions, or unbounded choice lists.
 */
export function narrowObservedModelOptions(
  options: readonly RuntimeSessionConfigOption[],
): RuntimeSessionConfigOption[] {
  const model = options.find(
    (option): option is Extract<RuntimeSessionConfigOption, { type: "select" }> =>
      option.category === "model"
      && option.type === "select"
      && option.options.some((choice) => isSwitchableModelChoiceValue(choice.value)),
  );
  if (!model) return [];
  const seen = new Set<string>();
  const choices = model.options
    .filter((choice) => {
      if (typeof choice.value !== "string" || !choice.value || choice.value.length > 256 || seen.has(choice.value)) {
        return false;
      }
      seen.add(choice.value);
      return true;
    })
    .slice(0, MAX_OBSERVED_MODEL_CHOICES)
    .map((choice) => ({
      value: choice.value,
      name: typeof choice.name === "string" && choice.name.length > 0 ? choice.name.slice(0, 256) : null,
      description: null,
      group: typeof choice.group === "string" && choice.group.length > 0 ? choice.group.slice(0, 128) : null,
    }));
  if (!choices.some((choice) => isSwitchableModelChoiceValue(choice.value))) return [];
  const narrowed: RuntimeSessionConfigOption = {
    id: model.id.slice(0, 256),
    name: model.name.slice(0, 256),
    description: null,
    category: "model",
    type: "select",
    current_value: model.current_value.slice(0, 256),
    options: choices,
  };
  const parsed = RuntimeSessionConfigOptionSchema.safeParse(narrowed);
  return parsed.success ? [parsed.data] : [];
}

function readAuthChangedMap(capabilities: unknown): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) return result;
  if (!Object.hasOwn(capabilities, COPY_AUTH_CHANGED_KEY)) return result;
  const raw = (capabilities as Record<string, unknown>)[COPY_AUTH_CHANGED_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
  for (const [runtimeKey, copies] of Object.entries(raw as Record<string, unknown>)) {
    if (!supportsObservedSessionOptions(runtimeKey)) continue;
    if (!copies || typeof copies !== "object" || Array.isArray(copies)) continue;
    const entries = new Map<string, string>();
    for (const [installation, value] of Object.entries(copies as Record<string, unknown>)) {
      if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
        entries.set(installation, value);
      }
    }
    if (entries.size > 0) result.set(runtimeKey, entries);
  }
  return result;
}

function serializeAuthChangedMap(
  map: Map<string, Map<string, string>>,
): Record<string, Record<string, string>> | null {
  const out: Record<string, Record<string, string>> = Object.create(null);
  let hasAny = false;
  for (const [runtimeKey, copies] of map) {
    if (!supportsObservedSessionOptions(runtimeKey) || copies.size === 0) continue;
    const bounded = [...copies.entries()]
      .sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]))
      .slice(0, MAX_WATERMARK_COPIES_PER_RUNTIME);
    const copyObj: Record<string, string> = Object.create(null);
    for (const [installation, value] of bounded) {
      copyObj[installation] = value;
    }
    out[runtimeKey] = copyObj;
    hasAny = true;
  }
  return hasAny ? out : null;
}

export function copyAuthChangedAt(
  capabilities: unknown,
  runtimeKey: string,
  installation: string,
): string | null {
  if (!supportsObservedSessionOptions(runtimeKey)) return null;
  return readAuthChangedMap(capabilities).get(runtimeKey)?.get(installation) ?? null;
}

const loginUsable = (copy: { logged_in: boolean | null; options?: { session_available?: boolean | null } | null }): boolean =>
  copy.logged_in !== false && copy.options?.session_available !== false;

/**
 * Preserves server-only per-copy auth/version invalidation watermarks across
 * Host heartbeats for supported runtimes (`acp_cursor` only), pruning vanished
 * installations so historical copies never accumulate unboundedly. Prototype-safe
 * against arbitrary external runtime/installation keys.
 */
export function withCopyAuthChangeWatermarks(
  next: Record<string, unknown>,
  previous: unknown,
  unprobed: boolean,
  nowIso: string = new Date().toISOString(),
): Record<string, unknown> {
  const map = readAuthChangedMap(previous);
  if (!unprobed) {
    const prevCaps = normalizeHostCapabilities(previous);
    const nextCaps = normalizeHostCapabilities(next);
    for (const runtimeKey of OBSERVED_SESSION_OPTIONS_RUNTIMES) {
      const prevCopies = new Map((prevCaps.installations[runtimeKey] ?? []).map((copy) => [copy.id, copy]));
      const nextCopies = new Map((nextCaps.installations[runtimeKey] ?? []).map((copy) => [copy.id, copy]));
      const currentWatermarks = map.get(runtimeKey) ?? new Map<string, string>();
      const nextWatermarks = new Map<string, string>();
      for (const [id, after] of nextCopies) {
        const before = prevCopies.get(id);
        // While a copy stays without a usable login nothing is observed of it, so its boundary stays too; it moves again
        // when the login returns. A boundary moved at every report would make each of them differ from the last.
        const changed = !before
          || before.logged_in !== after.logged_in
          || loginUsable(before) !== loginUsable(after)
          || (!loginUsable(after) && !currentWatermarks.has(id))
          || (before.version ?? null) !== (after.version ?? null)
          || (before.runtime_version ?? null) !== (after.runtime_version ?? null)
          || accountsScopeHash(before.accounts) !== accountsScopeHash(after.accounts);
        if (changed) {
          nextWatermarks.set(id, nowIso);
        } else {
          const existing = currentWatermarks.get(id);
          if (existing) nextWatermarks.set(id, existing);
        }
      }
      if (nextWatermarks.size > 0) map.set(runtimeKey, nextWatermarks);
      else map.delete(runtimeKey);
    }
  }
  const serialized = serializeAuthChangedMap(map);
  if (!serialized) return stripServerOnlyHostCapabilities(next) ?? next;
  return { ...next, [COPY_AUTH_CHANGED_KEY]: serialized };
}

/** Records a login/logout boundary on a Host copy so prior observed session options stop applying. */
export async function markHostCopyAuthChanged(
  db: Queryable,
  hostId: string,
  runtimeKey: string,
  installation: string,
  nowIso: string = new Date().toISOString(),
): Promise<void> {
  if (!supportsObservedSessionOptions(runtimeKey)) return;
  await withQueryableTransaction(db, async (tx) => {
    const row = (await tx.query<{ capabilities_json: unknown }>(
      `SELECT capabilities_json FROM hosts WHERE id = $1 AND status <> 'revoked' FOR UPDATE`,
      [hostId],
    )).rows[0];
    if (!row) return;
    const base = row.capabilities_json && typeof row.capabilities_json === "object" && !Array.isArray(row.capabilities_json)
      ? { ...(row.capabilities_json as Record<string, unknown>) }
      : {};
    const map = readAuthChangedMap(base);
    const copies = map.get(runtimeKey) ?? new Map<string, string>();
    copies.set(installation, nowIso);
    map.set(runtimeKey, copies);
    const serialized = serializeAuthChangedMap(map);
    if (serialized) base[COPY_AUTH_CHANGED_KEY] = serialized;
    await tx.query(
      `UPDATE hosts SET capabilities_json = $2::jsonb, updated_at = now() WHERE id = $1 AND status <> 'revoked'`,
      [hostId, JSON.stringify(base)],
    );
  });
}

async function readCurrentCopyScope(
  db: Queryable,
  hostId: string,
  runtimeKey: string,
  installation: string,
): Promise<{
  installation_version: string | null;
  runtime_version: string | null;
  copy_generation: string | null;
  accounts_hash: string;
  auth_changed_at: string | null;
} | null> {
  const [hostRow, genRow] = await Promise.all([
    db.query<{ capabilities_json: unknown }>(
      `SELECT capabilities_json FROM hosts WHERE id = $1 AND status <> 'revoked' LIMIT 1`,
      [hostId],
    ),
    db.query<{ generation: string }>(
      `SELECT generation FROM host_cli_copy_generations
        WHERE host_id = $1 AND runtime_key = $2 AND installation = $3
        LIMIT 1`,
      [hostId, runtimeKey, installation],
    ),
  ]);
  const rawCaps = hostRow.rows[0]?.capabilities_json;
  const copy = normalizeHostCapabilities(rawCaps)
    .installations[runtimeKey]
    ?.find((candidate) => candidate.id === installation);
  if (!copy || copy.logged_in === false || copy.options?.session_available === false || copy.login_unshareable === true) {
    return null;
  }
  return {
    installation_version: copy.version ?? null,
    runtime_version: copy.runtime_version ?? null,
    copy_generation: genRow.rows[0]?.generation ?? null,
    accounts_hash: accountsScopeHash(copy.accounts),
    auth_changed_at: copyAuthChangedAt(rawCaps, runtimeKey, installation),
  };
}

/**
 * Pins the copy's auth, version, generation, and account scope at Run launch
 * time so a mid-Run re-login or copy replacement cannot re-attribute an older
 * session's model catalog to the new login.
 */
export async function captureObservedSessionScope(
  db: Queryable,
  input: {
    hostId: string;
    runtimeKey: string;
    installation: string;
    capturedAt?: string;
  },
): Promise<ObservedSessionLaunchScope | null> {
  if (!supportsObservedSessionOptions(input.runtimeKey)) return null;
  const current = await readCurrentCopyScope(db, input.hostId, input.runtimeKey, input.installation);
  if (!current) return null;
  return {
    host_id: input.hostId,
    runtime_key: input.runtimeKey,
    installation: input.installation,
    ...current,
    captured_at: input.capturedAt ?? new Date().toISOString(),
  };
}

/**
 * Persists bounded Cursor model options observed from a real, successful,
 * native-backend Run inside that Run's own `model_override_json`, only if the
 * Host copy's auth watermark, version, generation, and accounts have not
 * changed since launch.
 */
export async function recordObservedSessionConfigOptions(
  db: Queryable,
  input: {
    runId: string;
    spaceId: string;
    launchScope: ObservedSessionLaunchScope;
    options: readonly RuntimeSessionConfigOption[];
  },
): Promise<void> {
  const { launchScope } = input;
  if (!supportsObservedSessionOptions(launchScope.runtime_key)) return;
  const narrowed = narrowObservedModelOptions(input.options);
  if (narrowed.length === 0) return;

  const current = await readCurrentCopyScope(
    db,
    launchScope.host_id,
    launchScope.runtime_key,
    launchScope.installation,
  );
  if (
    !current
    || current.installation_version !== launchScope.installation_version
    || current.runtime_version !== launchScope.runtime_version
    || current.copy_generation !== launchScope.copy_generation
    || current.accounts_hash !== launchScope.accounts_hash
    || current.auth_changed_at !== launchScope.auth_changed_at
  ) {
    return;
  }

  const stamp: ObservedSessionConfigStamp = {
    host_id: launchScope.host_id,
    runtime_key: launchScope.runtime_key,
    installation: launchScope.installation,
    installation_version: launchScope.installation_version,
    runtime_version: launchScope.runtime_version,
    copy_generation: launchScope.copy_generation,
    accounts_hash: launchScope.accounts_hash,
    observed_at: launchScope.captured_at,
    options: narrowed,
  };
  await db.query(
    `UPDATE runs
        SET model_override_json = COALESCE(model_override_json, '{}'::jsonb)
          || jsonb_build_object('acp_observed_session_config', $3::jsonb),
            updated_at = now()
      WHERE id = $1 AND space_id = $2`,
    [input.runId, input.spaceId, JSON.stringify(stamp)],
  );
}

function parseStamp(value: unknown): ObservedSessionConfigStamp | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.host_id !== "string"
    || typeof raw.runtime_key !== "string"
    || !supportsObservedSessionOptions(raw.runtime_key)
    || typeof raw.installation !== "string"
    || typeof raw.observed_at !== "string"
    || !Number.isFinite(Date.parse(raw.observed_at))
  ) {
    return null;
  }
  const options = RuntimeSessionConfigOptionSchema.array().safeParse(raw.options);
  if (!options.success) return null;
  const narrowed = narrowObservedModelOptions(options.data);
  if (narrowed.length === 0) return null;
  return {
    host_id: raw.host_id,
    runtime_key: raw.runtime_key,
    installation: raw.installation,
    installation_version: typeof raw.installation_version === "string" ? raw.installation_version : null,
    runtime_version: typeof raw.runtime_version === "string" ? raw.runtime_version : null,
    copy_generation: typeof raw.copy_generation === "string" ? raw.copy_generation : null,
    accounts_hash: typeof raw.accounts_hash === "string" ? raw.accounts_hash : "",
    observed_at: raw.observed_at,
    options: narrowed,
  };
}

/**
 * Supplements an empty Cursor Host capability probe with bounded model options
 * observed from the latest real successful native Run within the exact same
 * `(space, session, agent, user, host, runtime, installation, version, copy generation, account)`
 * scope. Never crosses users, sessions, installations, or accounts, and never
 * guesses when no valid observation exists.
 */
export async function readObservedSessionConfigOptions(
  db: Queryable,
  input: {
    spaceId: string;
    sessionId: string;
    agentId: string;
    userId: string;
    hostId: string;
    hostCapabilities: unknown;
    runtimeKey: string;
    installation: string;
    nowMs?: number;
  },
): Promise<RuntimeSessionConfigOption[]> {
  if (!supportsObservedSessionOptions(input.runtimeKey)) return [];
  const copy = normalizeHostCapabilities(input.hostCapabilities)
    .installations[input.runtimeKey]
    ?.find((candidate) => candidate.id === input.installation);
  if (!copy || copy.logged_in === false || copy.options?.session_available === false || copy.login_unshareable === true) {
    return [];
  }
  const authChanged = copyAuthChangedAt(input.hostCapabilities, input.runtimeKey, input.installation);
  const authChangedMs = authChanged ? Date.parse(authChanged) : null;
  const nowMs = input.nowMs ?? Date.now();
  const expectedVersion = copy.version ?? null;
  const expectedRuntimeVersion = copy.runtime_version ?? null;
  const expectedAccounts = accountsScopeHash(copy.accounts);

  const [genRow, candidates] = await Promise.all([
    db.query<{ generation: string }>(
      `SELECT generation FROM host_cli_copy_generations
        WHERE host_id = $1 AND runtime_key = $2 AND installation = $3
        LIMIT 1`,
      [input.hostId, input.runtimeKey, input.installation],
    ),
    db.query<{
      observed: unknown;
      host_task_thread_id: string | null;
      thread_status: string | null;
      thread_host_id: string | null;
      thread_runtime_key: string | null;
      thread_installation: string | null;
    }>(
      `SELECT run.model_override_json->'acp_observed_session_config' AS observed,
              run.host_task_thread_id,
              thread.status AS thread_status,
              thread.execution_host_id AS thread_host_id,
              thread.runtime_key AS thread_runtime_key,
              thread.runtime_installation AS thread_installation
         FROM runs run
         LEFT JOIN host_threads thread ON thread.id = run.host_task_thread_id
        WHERE run.space_id = $1
          AND run.session_id = $2
          AND run.agent_id = $3
          AND run.instructed_by_agent_id IS DISTINCT FROM run.agent_id
          AND COALESCE(run.instructed_by_user_id, run.owner_user_id) = $4
          AND run.runtime_key = $5
          AND run.model_provider_id IS NULL
          AND run.status IN ('succeeded', 'degraded')
          AND run.model_override_json ? 'acp_observed_session_config'
        ORDER BY run.ended_at DESC NULLS LAST, run.created_at DESC, run.id DESC
        LIMIT 5`,
      [input.spaceId, input.sessionId, input.agentId, input.userId, input.runtimeKey],
    ),
  ]);

  const expectedGeneration = genRow.rows[0]?.generation ?? null;
  for (const row of candidates.rows) {
    if (row.host_task_thread_id) {
      if (
        row.thread_status === null
        || row.thread_status === "closed"
        || row.thread_runtime_key !== input.runtimeKey
        || row.thread_installation !== input.installation
        || (row.thread_host_id !== null && row.thread_host_id !== input.hostId)
      ) {
        continue;
      }
    }
    const stamp = parseStamp(row.observed);
    if (!stamp) continue;
    if (
      stamp.host_id !== input.hostId
      || stamp.runtime_key !== input.runtimeKey
      || stamp.installation !== input.installation
      || stamp.installation_version !== expectedVersion
      || stamp.runtime_version !== expectedRuntimeVersion
      || stamp.copy_generation !== expectedGeneration
      || stamp.accounts_hash !== expectedAccounts
    ) {
      continue;
    }
    const observedMs = Date.parse(stamp.observed_at);
    if (nowMs - observedMs > OBSERVED_SESSION_OPTIONS_MAX_AGE_MS) continue;
    if (authChangedMs !== null && observedMs <= authChangedMs) continue;
    return stamp.options;
  }
  return [];
}
