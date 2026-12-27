import { z } from "zod";

/**
 * Several vendor accounts for one CLI copy on one Host.
 *
 * An account is a variant of an installation: `own~<account id>` or
 * `managed:<version>~<account id>`. It runs the same program from its own
 * login directory on the Host. Everything keyed by an installation id — the
 * login, the quota reading, a thread's pinned copy, an Agent's selection — is
 * therefore keyed by the account too, and a reader that does not know the form
 * finds no such installation instead of falling back to the copy's own login.
 *
 * The id is a random reference. What the account is called at the vendor, and
 * its credential, stay on the Host.
 */
export const NATIVE_ACCOUNT_SEPARATOR = "~";
export const NativeAccountIdSchema = z.string().regex(/^[a-f0-9]{10}$/u);
export const NativeAccountLabelSchema = z.string().trim().min(1).max(60).regex(/^[^\p{Cc}]+$/u);
/** Accounts one copy may hold beside its own login. */
export const NATIVE_ACCOUNT_LIMIT = 8;

const ACCOUNT_INSTALLATION = /^(own|managed:[A-Za-z0-9][A-Za-z0-9._-]*)~([a-f0-9]{10})$/u;

/** The account an installation id names; null for a copy's own login. */
export function installationAccountId(installation: string | null | undefined): string | null {
  return ACCOUNT_INSTALLATION.exec(installation ?? "")?.[2] ?? null;
}

/** The copy whose program runs. An id in any other form is returned unchanged, so it still matches nothing. */
export function baseInstallation(installation: string): string {
  return ACCOUNT_INSTALLATION.exec(installation)?.[1] ?? installation;
}

export function accountInstallation(base: string, accountId: string | null): string {
  return accountId ? `${base}${NATIVE_ACCOUNT_SEPARATOR}${accountId}` : base;
}

/** The machine's own copy, with whichever account. */
export function isOwnInstallation(installation: string | null | undefined): boolean {
  return baseInstallation(installation ?? "") === "own";
}

/** A daemon-managed copy, with whichever account. */
export function isManagedInstallation(installation: string | null | undefined): boolean {
  return (installation ?? "").startsWith("managed:");
}

/**
 * Runtimes whose login demonstrably stays inside a directory Rainver chooses.
 * The rest are not offered. OpenCode holds several provider accounts by itself,
 * and from 2.0 keeps them in the same store as its sessions. Antigravity does so
 * only on some Hosts, which each Host decides for itself (`not_isolated`). Any
 * other runtime here has not been checked.
 */
export const NATIVE_ACCOUNT_RUNTIMES = ["claude_code", "codex_cli", "acp_cursor", "acp_minimax_code", "acp_antigravity_acp"] as const;
export type NativeAccountRuntime = (typeof NATIVE_ACCOUNT_RUNTIMES)[number];
export function runtimeSupportsNativeAccounts(runtimeKey: string): runtimeKey is NativeAccountRuntime {
  return (NATIVE_ACCOUNT_RUNTIMES as readonly string[]).includes(runtimeKey);
}

/** What a daemon reports; absent from daemons that predate accounts. */
export const NativeAccountsCapabilitySchema = z.object({
  protocol: z.literal(1),
  /** False on a platform where a vendor login may live in a store shared by the whole machine (macOS Keychain). */
  supported: z.boolean(),
  runtimes: z.array(z.string().min(1).max(64)).max(32),
  /** Runtimes this daemon can keep apart on other Hosts but not here, for example because of a shared keyring. */
  not_isolated: z.array(z.string().min(1).max(64)).max(32).optional(),
});
export type NativeAccountsCapability = z.infer<typeof NativeAccountsCapabilitySchema>;

export const RuntimeNativeAccountSchema = z.object({
  id: NativeAccountIdSchema,
  /** The name its owner gave it, to tell accounts apart. */
  label: NativeAccountLabelSchema,
  /** Kept with its login, but no new Run may use it. */
  disabled: z.boolean(),
  /** The directory was signed in to a different vendor account than the one it was first used with. */
  identity_mismatch: z.boolean().optional(),
  /** A login is there, but the Host cannot read whose it is. It is not known to be somebody else's; it is not used either. */
  identity_unconfirmed: z.boolean().optional(),
});
export type RuntimeNativeAccount = z.infer<typeof RuntimeNativeAccountSchema>;

export type NativeAccountSupport = "supported" | "host_update_required" | "platform_unsupported" | "login_embedded" | "login_not_isolated";
/** Why accounts can or cannot be added to a copy of this runtime on this Host. */
export function nativeAccountSupport(capability: NativeAccountsCapability | null | undefined, runtimeKey: string): NativeAccountSupport {
  if (runtimeKey === "opencode") return "login_embedded";
  if (!runtimeSupportsNativeAccounts(runtimeKey)) return "login_not_isolated";
  if (!capability) return "host_update_required";
  if (!capability.supported) return "platform_unsupported";
  if (capability.not_isolated?.includes(runtimeKey)) return "login_not_isolated";
  return capability.runtimes.includes(runtimeKey) ? "supported" : "host_update_required";
}

/**
 * One change to the accounts of a copy, carried by the journaled Host command.
 * The control plane chooses the id, so a repeated command adds one account.
 */
export const NativeAccountActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("add"), account_id: NativeAccountIdSchema, label: NativeAccountLabelSchema }).strict(),
  z.object({ action: z.literal("update"), account_id: NativeAccountIdSchema, label: NativeAccountLabelSchema.optional(), disabled: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("remove"), account_id: NativeAccountIdSchema }).strict(),
]);
export type NativeAccountAction = z.infer<typeof NativeAccountActionSchema>;
