import { installationAccountId } from "@rainver/protocol";
import { accountIsolationProblem, accountLoginProblem, holdAccountForProbe, nativeAccountLogin, requireNativeAccount, type NativeAccountLogin } from "./nativeAccounts.js";
import { loggedIn, type ToolStateBoundary } from "./tools.js";

/** An account the daemon's own readers must leave alone. `foreign`: a reading kept for it no longer describes its login. */
export class AccountNotProbed extends Error {
  constructor(message: string, readonly foreign: boolean) { super(message); }
}

/**
 * What the account's login is worth, for the periodic report. While somebody is
 * signing it in or out this only looks and records nothing.
 */
export async function inspectAccount(runtimeKey: string, installation: string, state: ToolStateBoundary): Promise<NativeAccountLogin> {
  let release: (() => void) | null = null;
  try { release = holdAccountForProbe(runtimeKey, installation); } catch { /* being signed in, out or removed */ }
  try {
    const { home } = requireNativeAccount(runtimeKey, installation);
    return await nativeAccountLogin(runtimeKey, installation, await loggedIn(runtimeKey, home, state), release !== null);
  } finally {
    release?.();
  }
}

/**
 * Runs one of the daemon's own reads of a copy — its quota or its options —
 * that may reach the vendor. For an added account it first makes sure the read
 * would speak for that account, keeps a sign-in out while it runs, and looks
 * again afterwards, so a reading is never filed under somebody it is not about.
 * `signedOut` allows a read that needs no login, such as listing sign-in methods.
 */
export async function withAccountProbe<T>(
  runtimeKey: string,
  installation: string,
  state: ToolStateBoundary | null | undefined,
  options: { signedOut?: boolean },
  probe: () => Promise<T>,
): Promise<T> {
  if (!installationAccountId(installation)) return probe();
  const release = holdAccountForProbe(runtimeKey, installation);
  try {
    const admit = async () => {
      const { record, home } = requireNativeAccount(runtimeKey, installation);
      if (record.disabled) throw new AccountNotProbed("This account is disabled on the Host.", false);
      const shared = accountIsolationProblem(runtimeKey);
      if (shared) throw new AccountNotProbed(shared, false);
      const login = await nativeAccountLogin(runtimeKey, installation, await loggedIn(runtimeKey, home, state), true);
      if (login !== "signed_in" && !(login === "signed_out" && options.signedOut)) {
        throw new AccountNotProbed(accountLoginProblem(login, "this account"), true);
      }
    };
    await admit();
    const result = await probe();
    await admit();
    return result;
  } finally {
    release();
  }
}
