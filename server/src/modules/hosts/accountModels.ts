import {
  ACCOUNT_VERIFICATION_REQUIRED, baseInstallation,
  type CliAccountRef, type ConversationAccountModels, type RuntimeSessionConfigOption,
} from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { accountRef, effectiveAccountChoice, type ConversationAgent } from "../sessions/accountChoice.js";
import { hostInstallationAvailability } from "../sessions/executionRuntimeAvailability.js";
import { normalizeHostCapabilities } from "./capabilities.js";
import { mayContinueLogin } from "./loginReserveAuthority.js";

type ModelSelect = Extract<RuntimeSessionConfigOption, { type: "select" }>;
const modelSelect = (options: readonly RuntimeSessionConfigOption[]): ModelSelect | undefined =>
  options.find((option): option is ModelSelect => option.category === "model" && option.type === "select");
const choicesOf = (option: ModelSelect | undefined) => option?.options.filter(choice => choice.value !== "default") ?? [];

/**
 * The models of the accounts one Agent of a Room conversation may use, for the
 * person who may spend those logins; null where there is nothing to tell apart:
 * one account, equal lists, or a list not known. Read from what the Host last
 * reported. Under an automatic choice only the ticked accounts count.
 */
export async function conversationAccountModels(db: Queryable, input: ConversationAgent & {
  userId: string; hostId: string; runtimeKey: string; installation: string; capabilities: unknown;
  /** What the account in use offers. */
  options: readonly RuntimeSessionConfigOption[];
}): Promise<ConversationAccountModels | null> {
  const base = baseInstallation(input.installation);
  const copies = (normalizeHostCapabilities(input.capabilities).installations[input.runtimeKey] ?? []).filter(copy => baseInstallation(copy.id) === base);
  const select = modelSelect(input.options);
  const own = choicesOf(select);
  if (copies.length < 2 || !select || !own.length) return null;
  const room = await db.query("SELECT 1 FROM sessions WHERE space_id = $1 AND id = $2 AND room_id IS NOT NULL", [input.spaceId, input.sessionId]);
  if (!room.rows.length || !await mayContinueLogin(db, input.spaceId, input.userId, input.hostId)) return null;
  const { choice } = await effectiveAccountChoice(db, input);
  const unverified = new Set((await db.query<{ installation: string }>(
    "SELECT installation FROM host_runtime_usage WHERE host_id = $1 AND runtime_key = $2 AND quota_json->>'error' = $3",
    [input.hostId, input.runtimeKey, ACCOUNT_VERIFICATION_REQUIRED])).rows.map(row => row.installation));
  const compared = copies.flatMap(copy => {
    const account = accountRef(copy.id) as CliAccountRef;
    const inUse = copy.id === input.installation;
    if (choice?.mode === "auto" && !choice.accounts.includes(account)) return [];
    const usable = !unverified.has(copy.id)
      && hostInstallationAvailability({ capabilities_json: input.capabilities } as never, input.runtimeKey, copy.id).usable;
    if (!usable && (!inUse || choice?.mode === "auto")) return [];
    const option = inUse ? select : modelSelect(copy.options?.config_options ?? []);
    const models = option?.id === select.id ? choicesOf(option) : [];
    return models.length ? [{ account, label: copy.native_account?.label ?? null, inUse, models }] : [];
  }).sort((a, b) => Number(b.inUse) - Number(a.inUse)).slice(0, 16);
  const same = (models: typeof own) => models.length === own.length && models.every(model => own.some(entry => entry.value === model.value));
  if (compared.every(account => same(account.models))) return null;
  const models = new Map<string, ConversationAccountModels["models"][number]>();
  for (const { account, models: listed } of compared) for (const { value, name, description, group } of listed) {
    const known = models.get(value);
    if (known) { if (!known.accounts.includes(account)) known.accounts.push(account); }
    else models.set(value, { value, name, description, group, accounts: [account] });
  }
  return { mode: choice?.mode ?? "agent", accounts: compared.map(({ account, label }) => ({ account, label })), models: [...models.values()] };
}
