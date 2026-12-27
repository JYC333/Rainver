import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  NATIVE_ACCOUNT_LIMIT, NATIVE_ACCOUNT_RUNTIMES, NativeAccountIdSchema, NativeAccountLabelSchema, accountInstallation, baseInstallation,
  installationAccountId, isOwnInstallation, runtimeSupportsNativeAccounts,
  type NativeAccountAction, type NativeAccountsCapability, type RuntimeNativeAccount,
} from "@rainver/protocol";
import { ANTIGRAVITY_RUNTIME, antigravityEmail, antigravityUsesFiles, loginFilesOf } from "./antigravityLogin.js";
import { configDir } from "./config.js";
import { removeDurable, writeJsonDurable } from "./durableFile.js";

/**
 * Added vendor accounts of a CLI copy (`@rainver/protocol` `nativeAccounts.ts`).
 *
 * Each account is one directory:
 * `<config dir>/native-accounts/<runtime>/<own|managed>/<id>/` with
 * `account.json` (name, state) and `home/`, the HOME its vendor login lives in.
 * It is a sibling of the copy's own login home, never inside it or inside a
 * version tree, so the machine's login is untouched and an upgrade keeps every
 * account. The program and its launch come from the copy.
 *
 * A selected account that is missing, disabled, signed out, signed in as
 * somebody else or as nobody this Host can name is an error. Nothing here ever answers with another login.
 */
export interface NativeAccountRecord extends RuntimeNativeAccount {
  /** Hash of the vendor identity this directory was first signed in as; stays on this Host. */
  identity: string | null;
  created_at: string;
}
interface StoredAccount { version: 1; id: string; label: string; disabled: boolean; identity: string | null; created_at: string }
export interface NativeAccount { record: NativeAccountRecord; home: string }
type CredentialLocation = { home_subdir: string; credential_file: string };

const RUNTIME_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function nativeAccountsCapability(platform: NodeJS.Platform = process.platform): NativeAccountsCapability {
  // macOS Claude Code signs in through the Keychain, one per machine user. No other platform was verified.
  const shared = NATIVE_ACCOUNT_RUNTIMES.filter((runtimeKey) => accountIsolationProblem(runtimeKey) !== null);
  return {
    protocol: 1, supported: platform === "linux", runtimes: NATIVE_ACCOUNT_RUNTIMES.filter((runtimeKey) => !shared.includes(runtimeKey)),
    ...(shared.length ? { not_isolated: shared } : {}),
  };
}

/**
 * Why this Host, as it is now, cannot keep separate logins for a runtime that
 * otherwise can have them; null when it can. An account added earlier is then
 * not used, and stays until it is removed or the Host is as it was.
 */
export function accountIsolationProblem(runtimeKey: string): string | null {
  return runtimeKey === ANTIGRAVITY_RUNTIME && !antigravityUsesFiles()
    ? "Antigravity CLI may keep its login in the keyring this whole Host shares, so separate accounts cannot be used here."
    : null;
}

function copyDir(runtimeKey: string, own: boolean): string {
  if (!RUNTIME_SEGMENT.test(runtimeKey)) throw new Error(`Unusable runtime key: ${runtimeKey}`);
  return join(configDir(), "native-accounts", runtimeKey, own ? "own" : "managed");
}
const recordPath = (dir: string) => join(dir, "account.json");

function readStored(dir: string, id: string): StoredAccount | null {
  try {
    const value = JSON.parse(readFileSync(recordPath(dir), "utf8")) as Partial<StoredAccount>;
    if (value.version !== 1 || value.id !== id || typeof value.disabled !== "boolean" || !NativeAccountLabelSchema.safeParse(value.label).success) return null;
    return { version: 1, id, label: value.label!, disabled: value.disabled, identity: typeof value.identity === "string" ? value.identity : null, created_at: String(value.created_at ?? "") };
  } catch {
    return null;
  }
}

/** The account an installation id names, or null when this Host does not have it. */
export function nativeAccount(runtimeKey: string, installation: string): NativeAccount | null {
  const id = installationAccountId(installation);
  if (!id || !RUNTIME_SEGMENT.test(runtimeKey)) return null;
  const dir = join(copyDir(runtimeKey, isOwnInstallation(installation)), id);
  const record = readStored(dir, id);
  return record ? { record, home: join(dir, "home") } : null;
}

export function requireNativeAccount(runtimeKey: string, installation: string): NativeAccount {
  const account = nativeAccount(runtimeKey, installation);
  if (!account) throw new Error(`This Host does not have the selected ${runtimeKey} account. Choose another account; Rainver never switches by itself.`);
  return account;
}

/** Every account of one copy, oldest first, with the installation id each is reported under. */
export function nativeAccountsOf(runtimeKey: string, base: string): Array<NativeAccount & { installation: string }> {
  if (!runtimeSupportsNativeAccounts(runtimeKey)) return [];
  let ids: string[];
  try {
    ids = readdirSync(copyDir(runtimeKey, isOwnInstallation(base)));
  } catch {
    return [];
  }
  return ids.flatMap((id) => {
    if (!NativeAccountIdSchema.safeParse(id).success) return [];
    const installation = accountInstallation(base, id);
    const account = nativeAccount(runtimeKey, installation);
    return account ? [{ ...account, installation }] : [];
  }).sort((a, b) => a.record.created_at.localeCompare(b.record.created_at) || a.record.id.localeCompare(b.record.id));
}

// --- Vendor identity --------------------------------------------------------

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const json = async (path: string) => record(JSON.parse(await readFile(path, "utf8")));
const jwtPayload = (token: unknown) =>
  typeof token === "string" ? record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))) : {};
const text = (value: unknown) => typeof value === "string" && value ? value : null;

/** CLIs whose files name no vendor account, so a login by somebody else cannot be noticed. Every other one must say who it is. */
const IDENTITY_NOT_READABLE = new Set<string>(["acp_minimax_code"]);
const IDENTITY_RETRY_MS = 100;

/**
 * Who a login directory is signed in as, from the vendor's own local files and
 * without a request. Null when the files do not say.
 */
async function vendorIdentity(runtimeKey: string, home: string): Promise<string | null> {
  try {
    let parts: Array<string | null>;
    if (runtimeKey === "codex_cli") {
      const tokens = record((await json(join(home, ".codex", "auth.json"))).tokens);
      parts = [text(jwtPayload(tokens.id_token).sub), text(tokens.account_id)];
    } else if (runtimeKey === "claude_code") {
      const account = record((await json(join(home, ".claude.json"))).oauthAccount);
      parts = [text(account.accountUuid), text(account.organizationUuid)];
    } else if (runtimeKey === "acp_cursor") {
      parts = [text(jwtPayload((await json(join(home, ".config", "cursor", "auth.json"))).accessToken).sub)];
    } else if (runtimeKey === ANTIGRAVITY_RUNTIME) {
      parts = [await antigravityEmail(home)];
    } else return null;
    return parts.every(Boolean) ? createHash("sha256").update(JSON.stringify([runtimeKey, ...parts])).digest("hex") : null;
  } catch {
    return null;
  }
}

/**
 * What an account's login is worth right now. Only `signed_in` may be used.
 * `mismatch` is a different vendor account than the one it was first used with;
 * `unconfirmed` is a login whose owner cannot be read, which is neither taken
 * for the known one nor called somebody else.
 */
export type NativeAccountLogin = "signed_in" | "signed_out" | "unconfirmed" | "mismatch";

/**
 * Judges one login. `loggedIn` is what the copy's login check just said.
 *
 * The first identity seen is the one the sessions, quota and Agents of this
 * account belong to from then on, so it is recorded only from a login that is
 * present, and only by a caller that `holds` the account against a sign-in:
 * Claude Code keeps the last identity in a file of its own while nobody is
 * signed in, and until a sign-in ends that file may still name the one before.
 */
export async function nativeAccountLogin(runtimeKey: string, installation: string, loggedIn: boolean | null, holds: boolean): Promise<NativeAccountLogin> {
  if (loggedIn === false) return "signed_out";
  const account = nativeAccount(runtimeKey, installation);
  if (loggedIn === null || !account || accountIsolationProblem(runtimeKey)) return "unconfirmed";
  if (IDENTITY_NOT_READABLE.has(runtimeKey)) return "signed_in";
  let current = await vendorIdentity(runtimeKey, account.home);
  if (!current) {
    // A Run renewing its login may be rewriting the file at this moment.
    await new Promise((resolve) => setTimeout(resolve, IDENTITY_RETRY_MS));
    current = await vendorIdentity(runtimeKey, account.home);
  }
  if (!current) return "unconfirmed";
  let known = account.record.identity;
  if (!known && holds) {
    try {
      await changeRecord(runtimeKey, installation, (stored) => stored.identity ? stored : { ...stored, identity: current });
    } catch {
      return "unconfirmed";
    }
    known = nativeAccount(runtimeKey, installation)?.record.identity ?? null;
    if (!known) return "unconfirmed";
  }
  return !known || known === current ? "signed_in" : "mismatch";
}

/** Why a login that is not `signed_in` cannot be used; `name` is how the message calls the account. */
export function accountLoginProblem(login: Exclude<NativeAccountLogin, "signed_in">, name: string): string {
  if (login === "signed_out") return `Sign in to ${name} on its Execution Host, then retry.`;
  if (login === "mismatch") return `${name[0]!.toUpperCase()}${name.slice(1)} is signed in as a different vendor account. Sign in with the original one, or add the other as a new account.`;
  return `This Host cannot confirm which vendor account ${name} is signed in as. Sign in to it again with the original account, then retry.`;
}

// --- Use --------------------------------------------------------------------

/** `runs` and `logins` name a person's action in a refusal; `probes` are the daemon's own short reads. */
interface Use { runs: number; logins: number; probes: number; removing: boolean }
const uses = new Map<string, Use>();
const useKey = (runtimeKey: string, installation: string) =>
  `${runtimeKey}\0${isOwnInstallation(installation) ? "own" : "managed"}\0${installationAccountId(installation)}`;

function hold(runtimeKey: string, installation: string, kind: "runs" | "logins" | "probes"): () => void {
  const key = useKey(runtimeKey, installation);
  const use = uses.get(key) ?? { runs: 0, logins: 0, probes: 0, removing: false };
  if (use.removing) throw new Error("This account is being removed from the Host.");
  if (use.logins) {
    throw new Error(kind === "logins"
      ? "This account is already being signed in or out on the Host. Finish or close that first; a sign-in left open in a browser ends by itself within a few minutes."
      : "This account is being signed in or out on the Host; retry in a moment.");
  }
  if (kind === "logins" && use.runs) throw new Error("A Run is using this account. Wait for it to finish, or stop it, before signing in or out.");
  use[kind] += 1;
  uses.set(key, use);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    use[kind] -= 1;
    if (!use.runs && !use.logins && !use.probes && !use.removing) uses.delete(key);
  };
}
const nothing = () => {};
const ifAccount = (kind: "runs" | "logins" | "probes") => (runtimeKey: string, installation: string) =>
  installationAccountId(installation) ? hold(runtimeKey, installation, kind) : nothing;
/** Held by a Run from its preparation until its process group is gone. */
export const holdAccountForRun = ifAccount("runs");
/**
 * Held by one sign-in or sign-out at a time, until its vendor program has
 * really stopped: two of them would write one login directory. Probes that
 * were already running are waited for with `accountProbesDone`.
 */
export const holdAccountForLogin = ifAccount("logins");
/** Refused while the account is signed in or out: the reading could belong to the login before or after. */
export const holdAccountForProbe = ifAccount("probes");

const PROBE_WAIT_MS = 60_000;
/** Resolves when no probe uses the account any more; null when none does. A vendor program may rewrite the login file while it reads its quota. */
export function accountProbesDone(runtimeKey: string, installation: string, waitMs = PROBE_WAIT_MS): Promise<void> | null {
  const use = uses.get(useKey(runtimeKey, installation));
  if (!use?.probes) return null;
  return (async () => {
    const deadline = Date.now() + waitMs;
    while (use.probes) {
      if (Date.now() >= deadline) throw new Error("This account is still being checked. Retry in a moment.");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  })();
}

/** Tests only. */
export function resetNativeAccountUseForTest(): void { uses.clear(); }

// --- Changes ----------------------------------------------------------------

/** Read-modify-write of account records, one at a time. */
let changes: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const result = changes.then(work, work);
  changes = result.catch(() => undefined);
  return result;
}

function changeRecord(runtimeKey: string, installation: string, change: (stored: StoredAccount) => StoredAccount): Promise<void> {
  return serialized(async () => {
    const id = installationAccountId(installation)!;
    const dir = join(copyDir(runtimeKey, isOwnInstallation(installation)), id);
    const stored = readStored(dir, id);
    if (!stored) throw new Error("This account is no longer on the Host.");
    const next = change(stored);
    if (JSON.stringify(next) !== JSON.stringify(stored)) await writeJsonDurable(recordPath(dir), next);
  });
}

/**
 * Two accounts of one copy never share a name. Checked here, where changes run
 * one after another: the control plane knows only the last heartbeat's names.
 */
function requireFreeLabel(runtimeKey: string, base: string, accountId: string, label: string): void {
  if (nativeAccountsOf(runtimeKey, base).some(({ record }) => record.id !== accountId && record.label.toLowerCase() === label.toLowerCase())) {
    throw new Error("Another account of this CLI already has this name.");
  }
}

/**
 * Applies one account change. Repeating a change that already happened
 * succeeds, so an interrupted command can be finished by running it again.
 * `credential` is where the runtime keeps its login under a state root.
 */
export async function changeNativeAccount(
  runtimeKey: string,
  base: string,
  operation: NativeAccountAction,
  credential: CredentialLocation | null,
  probeWaitMs = PROBE_WAIT_MS,
): Promise<string> {
  const capability = nativeAccountsCapability();
  // An account this Host could keep before can still be renamed, disabled and removed.
  const kept = operation.action !== "add" && accountIsolationProblem(runtimeKey) !== null;
  if (!capability.supported || !(kept || capability.runtimes.includes(runtimeKey))) {
    throw new Error(accountIsolationProblem(runtimeKey) ?? "This Host cannot keep separate accounts for this CLI.");
  }
  if (installationAccountId(base) || baseInstallation(base) !== base) throw new Error("Accounts are added to a CLI copy, not to another account.");
  const installation = accountInstallation(base, operation.account_id);
  const dir = join(copyDir(runtimeKey, isOwnInstallation(base)), operation.account_id);
  if (operation.action === "add") {
    await serialized(async () => {
      if (readStored(dir, operation.account_id)) return;
      if (nativeAccountsOf(runtimeKey, base).length >= NATIVE_ACCOUNT_LIMIT) throw new Error(`This CLI copy already has ${NATIVE_ACCOUNT_LIMIT} added accounts.`);
      requireFreeLabel(runtimeKey, base, operation.account_id, operation.label);
      await mkdir(join(dir, "home"), { recursive: true, mode: 0o700 });
      const stored: StoredAccount = { version: 1, id: operation.account_id, label: operation.label, disabled: false, identity: null, created_at: new Date().toISOString() };
      await writeJsonDurable(recordPath(dir), stored);
    });
  } else if (operation.action === "update") {
    await changeRecord(runtimeKey, installation, (stored) => {
      if (operation.label !== undefined && operation.label !== stored.label) requireFreeLabel(runtimeKey, base, stored.id, operation.label);
      return {
        ...stored,
        ...(operation.label !== undefined ? { label: operation.label } : {}),
        ...(operation.disabled !== undefined ? { disabled: operation.disabled } : {}),
      };
    });
  } else {
    await removeAccount(runtimeKey, installation, dir, credential, probeWaitMs);
  }
  return installation;
}

async function removeAccount(runtimeKey: string, installation: string, dir: string, credential: CredentialLocation | null, probeWaitMs: number): Promise<void> {
  const key = useKey(runtimeKey, installation);
  const use = uses.get(key) ?? { runs: 0, logins: 0, probes: 0, removing: false };
  if (use.removing) throw new Error("This account is already being removed.");
  if (use.runs) throw new Error("A Run is using this account. Wait for it to finish, or stop it, before removing the account.");
  if (use.logins) throw new Error("This account is being signed in or out. Finish or close that first.");
  use.removing = true;
  uses.set(key, use);
  try {
    await accountProbesDone(runtimeKey, installation, probeWaitMs);
    await serialized(async () => {
      // The record goes first: a removal that stops half-way leaves an account nothing can select.
      if (await stat(recordPath(dir)).then(() => true, () => false)) await removeDurable(recordPath(dir));
      await removeProfileLogins(runtimeKey, installationAccountId(installation)!, credential);
      await rm(dir, { recursive: true, force: true });
    });
  } finally {
    use.removing = false;
    if (!use.runs && !use.logins && !use.probes) uses.delete(key);
  }
}

/**
 * A CLI that refreshes by replacing the file leaves a private copy of the login
 * in the Agent profile it ran in. Removing the account removes those too, and
 * only those: the Agent's history there is not the account's.
 */
async function removeProfileLogins(runtimeKey: string, accountId: string, credential: CredentialLocation | null): Promise<void> {
  if (!credential) return;
  const names = (dir: string) => readdir(dir).catch(() => [] as string[]);
  const root = join(configDir(), "agents");
  for (const agent of await names(root)) {
    const profiles = join(root, agent, "profiles");
    for (const kind of await names(profiles)) {
      for (const container of await names(join(profiles, kind))) {
        for (const file of loginFilesOf(credential)) await rm(join(profiles, kind, container, runtimeKey, `ambient.${accountId}`, file), { force: true });
      }
    }
  }
}

export function reportedAccount(record: NativeAccountRecord, login: NativeAccountLogin): RuntimeNativeAccount {
  return {
    id: record.id, label: record.label, disabled: record.disabled,
    ...(login === "mismatch" ? { identity_mismatch: true } : {}),
    ...(login === "unconfirmed" ? { identity_unconfirmed: true } : {}),
  };
}
