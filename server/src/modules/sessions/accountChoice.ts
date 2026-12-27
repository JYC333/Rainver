import {
  accountInstallation, baseInstallation, isManagedInstallation, CLI_ACCOUNT_DEFAULT, CliAccountChoiceSchema, IDLE_SUMMARY_MIN_TOKENS_DEFAULT,
  IdleSummarySettingSchema, installationAccountId,
  type CliAccountChoice, type CliAccountChoiceSave, type IdleSummarySave, type IdleSummarySetting,
} from "@rainver/protocol";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import { defineScopedSetting, ScopedSettingsStore, settingsRecord } from "../settings/scopedSettings.js";

/**
 * Where the choice of a CLI account lives (`modules/rooms.md`, "Conversation
 * accounts"): on the conversation, for one Agent, else for every Agent on the
 * same Host and copy of the CLI, else the Host owner's default for that copy,
 * else the account the Agent's runtime names.
 * It is a choice among logins the Host already holds; nothing here reads or
 * moves a credential.
 */
export interface CliWideChoice { choice: CliAccountChoice | null; source: "cli" | "default" | "agent" }
export interface EffectiveAccountChoice { choice: CliAccountChoice | null; source: "conversation" | CliWideChoice["source"]; cli: CliWideChoice }

const DEFAULT_IDLE_SUMMARY: IdleSummarySetting = { enabled: false, min_tokens: IDLE_SUMMARY_MIN_TOKENS_DEFAULT };

/** The Host owner's own defaults for every conversation that has no choice of its own. */
export const CLI_CONTINUITY = defineScopedSetting<{ accounts: Record<string, CliAccountChoice>; idle_summary: IdleSummarySetting }>({
  key: "cli_continuity",
  scopeType: "user",
  defaults: { accounts: {}, idle_summary: DEFAULT_IDLE_SUMMARY },
  parse(value) {
    const record = settingsRecord(value);
    const accounts: Record<string, CliAccountChoice> = {};
    for (const [key, choice] of Object.entries(objectValue(record.accounts))) {
      const parsed = CliAccountChoiceSchema.safeParse(choice);
      // A named account is one conversation's decision; only an automatic choice can stand for others.
      if (parsed.success && parsed.data.mode === "auto") accounts[key] = parsed.data;
    }
    return { accounts, idle_summary: IdleSummarySettingSchema.safeParse(record.idle_summary).data ?? DEFAULT_IDLE_SUMMARY };
  },
});

export interface ConversationAgent { spaceId: string; sessionId: string; agentId: string }

const runtimeSlot = (hostId: string, runtimeKey: string) => `${hostId}:${runtimeKey}`;

/**
 * One copy of a CLI on one Host: the machine's own and Rainver's managed one
 * hold different logins. Managed versions share theirs, so an upgrade keeps it.
 */
export const cliSlot = (hostId: string, runtimeKey: string, installation: string) =>
  `${runtimeSlot(hostId, runtimeKey)}:${isManagedInstallation(installation) ? "managed" : baseInstallation(installation)}`;

async function hostOwner(db: Queryable, hostId: string): Promise<string | null> {
  return (await db.query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM hosts WHERE id=$1", [hostId])).rows[0]?.owner_user_id ?? null;
}

async function stored(db: Queryable, target: ConversationAgent, key: string): Promise<unknown> {
  return (await db.query<{ value: unknown }>(
    "SELECT metadata_json->$3::text->$4::text AS value FROM sessions WHERE space_id=$1 AND id=$2",
    [target.spaceId, target.sessionId, key, target.agentId],
  )).rows[0]?.value ?? null;
}

/** Called only inside the authorized conversation settings transaction. Null removes the entry. */
async function store(db: Queryable, target: ConversationAgent, key: string, value: unknown, entry = target.agentId): Promise<void> {
  await db.query(
    `UPDATE sessions SET metadata_json=jsonb_set(COALESCE(metadata_json,'{}'::jsonb),ARRAY[$3::text],
       CASE WHEN $5::jsonb IS NULL THEN COALESCE(metadata_json->$3::text,'{}'::jsonb) - $4::text
            ELSE COALESCE(metadata_json->$3::text,'{}'::jsonb) || jsonb_build_object($4::text,$5::jsonb) END),updated_at=now()
      WHERE space_id=$1 AND id=$2`,
    [target.spaceId, target.sessionId, key, entry, value === null ? null : JSON.stringify(value)],
  );
}

interface ChoiceRow { own: unknown; cli: unknown; idle: unknown; cli_idle: unknown; owner_user_id: string | null; profile_installation: string | null; own_login: boolean | null }

/** What is saved on the conversation, and the copy of the CLI the Agent's runtime names. */
async function savedChoices(db: Queryable, target: ConversationAgent & { hostId: string; runtimeKey: string }): Promise<ChoiceRow | null> {
  return (await db.query<ChoiceRow>(
    `SELECT session.metadata_json->'account_choice'->$3::text AS own, session.metadata_json->'cli_account_choice' AS cli,
            session.metadata_json->'idle_summary'->$3::text AS idle, session.metadata_json->'cli_idle_summary' AS cli_idle,
            (SELECT owner_user_id FROM hosts WHERE id=$4) AS owner_user_id, profile.runtime_installation AS profile_installation, profile.own_login
       FROM sessions session
       LEFT JOIN LATERAL (
         SELECT p.runtime_installation, COALESCE(b.backend_mode_snapshot, p.backend_mode) = 'runtime_native' AS own_login FROM agent_runtime_profiles p
           LEFT JOIN session_conversation_backends b ON b.runtime_profile_id=p.id AND b.space_id=session.space_id AND b.session_id=session.id AND b.agent_id=p.agent_id
          WHERE p.space_id=session.space_id AND p.agent_id=$3 AND p.runtime_key=$5 AND (b.id IS NOT NULL OR p.is_default)
          ORDER BY b.created_at NULLS LAST, b.id LIMIT 1) profile ON true
      WHERE session.space_id=$1 AND session.id=$2`,
    [target.spaceId, target.sessionId, target.agentId, target.hostId, target.runtimeKey],
  )).rows[0] ?? null;
}

export async function effectiveAccountChoice(
  db: Queryable, target: ConversationAgent & { hostId: string; runtimeKey: string },
): Promise<EffectiveAccountChoice> {
  const row = await savedChoices(db, target);
  const slot = cliSlot(target.hostId, target.runtimeKey, row?.profile_installation ?? "own");
  const defaults = row?.owner_user_id ? (await new ScopedSettingsStore(db).get(CLI_CONTINUITY, row.owner_user_id)).value.accounts : {};
  // Defaults saved before copies were told apart stand for both.
  const byDefault = defaults[slot] ?? defaults[runtimeSlot(target.hostId, target.runtimeKey)];
  // Said of the CLI's logins: an Agent here on a model Provider spends none of them.
  const saved = row?.own_login === false ? {} : objectValue(objectValue(row?.cli)[slot]);
  const cli: CliWideChoice = "choice" in saved
    ? { choice: CliAccountChoiceSchema.safeParse(saved.choice).data ?? null, source: "cli" }
    : byDefault ? { choice: byDefault, source: "default" } : { choice: null, source: "agent" };
  const own = objectValue(row?.own);
  // Kept with the copy it was made for: another copy, CLI or Host has other accounts. Saved before copies were told apart, it names the runtime only.
  if (!("choice" in own) || ![slot, runtimeSlot(target.hostId, target.runtimeKey)].includes(String(own.slot))) return { ...cli, cli };
  const choice = CliAccountChoiceSchema.safeParse(own.choice).data ?? null;
  // An earlier "the Agent's own account" is no exception: it declined the person's default, not a choice made here since.
  if (!choice) return cli.source === "cli" ? { ...cli, cli } : { choice: null, source: "agent", cli };
  // An exception names accounts; where the CLI chooses among several, how is set there.
  const rules = cli.choice?.mode === "auto" ? cli.choice : null;
  return { source: "conversation", cli, choice: choice.mode === "auto" && rules
    ? { ...choice, strategy: rules.strategy, new_max_pct: rules.new_max_pct, keep_max_pct: rules.keep_max_pct } : choice };
}

export async function saveAccountChoice(
  db: Queryable, target: ConversationAgent & { hostId: string; runtimeKey: string; installation: string; userId: string }, save: CliAccountChoiceSave,
): Promise<void> {
  const runtime = runtimeSlot(target.hostId, target.runtimeKey), slot = cliSlot(target.hostId, target.runtimeKey, target.installation);
  if (save.scope === "cli") await store(db, target, "cli_account_choice", { user_id: target.userId, choice: save.choice }, slot);
  else await store(db, target, "account_choice", save.choice && { user_id: target.userId, slot, choice: save.choice });
  if (!save.save_as_default || await hostOwner(db, target.hostId) !== target.userId) return;
  await new ScopedSettingsStore(db).update(CLI_CONTINUITY, target.userId, current => {
    const accounts = { ...current.accounts };
    if (save.choice) accounts[slot] = save.choice;
    else { delete accounts[slot]; delete accounts[runtime]; }
    return { ...current, accounts };
  }, { updatedByUserId: target.userId });
}

export async function idleSummarySetting(
  db: Queryable, target: ConversationAgent & { hostId: string; runtimeKey: string }, ownerUserId: string | null,
): Promise<{ setting: IdleSummarySetting; source: "conversation" | "default" }> {
  const row = await savedChoices(db, target);
  // One Agent's own setting is from before it was kept for the CLI; saving that one removes it.
  for (const value of [row?.idle, objectValue(row?.cli_idle)[cliSlot(target.hostId, target.runtimeKey, row?.profile_installation ?? "own")]]) {
    const own = IdleSummarySettingSchema.safeParse(value);
    if (own.success) return { setting: own.data, source: "conversation" };
  }
  return {
    setting: ownerUserId ? (await new ScopedSettingsStore(db).get(CLI_CONTINUITY, ownerUserId)).value.idle_summary : DEFAULT_IDLE_SUMMARY,
    source: "default",
  };
}

/** `agentIds`: the conversation's Agents on this copy of the CLI. */
export async function saveIdleSummary(
  db: Queryable, target: ConversationAgent & { hostId: string; runtimeKey: string; installation: string; userId: string }, agentIds: readonly string[], save: IdleSummarySave,
): Promise<void> {
  await store(db, target, "cli_idle_summary", save.setting, cliSlot(target.hostId, target.runtimeKey, target.installation));
  for (const agentId of agentIds) await store(db, target, "idle_summary", null, agentId);
  if (!save.save_as_default) return;
  await new ScopedSettingsStore(db).update(CLI_CONTINUITY, target.userId,
    current => ({ ...current, idle_summary: save.setting ?? DEFAULT_IDLE_SUMMARY }), { updatedByUserId: target.userId });
}

/** A person started this Agent over here: nothing from before now is carried into a later session. */
export async function markContextReset(db: Queryable, target: ConversationAgent): Promise<void> {
  await store(db, target, "context_reset_at", (await db.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now);
}

export async function contextResetAt(db: Queryable, target: ConversationAgent): Promise<string | null> {
  const value = await stored(db, target, "context_reset_at");
  return typeof value === "string" ? value : null;
}

export function accountRef(installation: string): string {
  return installationAccountId(installation) ?? CLI_ACCOUNT_DEFAULT;
}

export function installationOfAccount(copy: string, ref: string): string {
  return accountInstallation(baseInstallation(copy), ref === CLI_ACCOUNT_DEFAULT ? null : ref);
}

/**
 * The copy and account a bound Profile runs on in one conversation. A choice
 * replaces only the account; which copy of the CLI runs stays the Profile's.
 * Under an automatic choice the thread's current account stands: only a turn
 * moves it (`hosts/accountSelection.ts`).
 */
export function chosenInstallation(
  profile: { runtime_key: string; runtime_installation: string | null },
  thread: { runtime_key: string; runtime_installation: string | null },
  choice: CliAccountChoice | null,
): string | null {
  if (!choice || !profile.runtime_installation || !thread.runtime_installation
    || profile.runtime_key !== thread.runtime_key) return profile.runtime_installation;
  return installationOfAccount(profile.runtime_installation, choice.mode === "fixed" ? choice.account : accountRef(thread.runtime_installation));
}
