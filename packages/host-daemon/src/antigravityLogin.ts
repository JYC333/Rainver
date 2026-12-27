import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";

/**
 * Where Antigravity CLI keeps a Google sign-in, and when that is a file.
 *
 * Read off CLI 1.6.1 with synthetic logins; the vendor documents none of it.
 * There are two generations, side by side in one directory. `agy acp --login`
 * and older releases write the first token file. `agy login` writes the
 * "unified" one and an empty session flag. A release that knows the flag uses
 * only the unified token while the flag is there, and only the first one
 * otherwise; an older release knows only the first. A refresh writes a new file
 * and renames it into place, which replaces a link. `agy logout` removes all three.
 *
 * Elsewhere the token goes to the Secret Service of the session bus, under one
 * name for the whole machine user, whatever the state directory is.
 */
export const ANTIGRAVITY_RUNTIME = "acp_antigravity_acp";
const DIRECTORY = ".gemini/antigravity-cli";
const TOKEN = "antigravity-oauth-token";
const UNIFIED = `${TOKEN}-unified`;
const UNIFIED_SESSION = `${TOKEN}-unified-session`;
/** Every file of a login, relative to its HOME or profile. */
export const ANTIGRAVITY_LOGIN_FILES: readonly string[] = [TOKEN, UNIFIED, UNIFIED_SESSION].map((name) => `${DIRECTORY}/${name}`);

/** The server's state boundary names only the first generation, which every Host version understands. */
export function isAntigravityLogin(location: { home_subdir?: string; credential_file?: string } | null | undefined): boolean {
  return location?.home_subdir === DIRECTORY && location.credential_file === TOKEN;
}

/** The files that make up the login a boundary names, relative to its HOME. */
export function loginFilesOf(location: { home_subdir: string; credential_file: string }): readonly string[] {
  return isAntigravityLogin(location) ? ANTIGRAVITY_LOGIN_FILES : [join(location.home_subdir, location.credential_file)];
}

// --- Where this Host makes it keep a login ------------------------------------

export interface AntigravityHost {
  platform: NodeJS.Platform;
  kernel: string;
  env: NodeJS.ProcessEnv;
  uid: number | undefined;
  exists(path: string): boolean;
}
let hostForTest: AntigravityHost | null = null;
/** Tests only: judge this Host instead of the machine the test runs on. */
export function __setAntigravityHostForTests(host: AntigravityHost | null): void { hostForTest = host; }

/**
 * Whether the CLI keeps its login in files here: under WSL, which it recognises
 * by the kernel's name, or where no session bus can be found. Asked at every
 * use, because a bus can appear while the daemon runs.
 */
export function antigravityUsesFiles(): boolean {
  const host = hostForTest ?? { platform: process.platform, kernel: release(), env: process.env, uid: process.getuid?.(), exists: existsSync };
  if (host.platform !== "linux") return false;
  if (/microsoft/i.test(host.kernel)) return true;
  if (host.env.DBUS_SESSION_BUS_ADDRESS?.trim()) return false;
  // Where D-Bus clients look when the variable is not set.
  const directories = [host.env.XDG_RUNTIME_DIR, host.uid === undefined ? undefined : `/run/user/${host.uid}`];
  return !directories.some((directory) => directory && host.exists(join(directory, "bus")));
}

/**
 * For every process that acts for an added account. The first value asks for
 * file storage; it is undocumented and not every release obeys it. The second
 * holds for all of them: a bus nobody can connect to is no store to share. A
 * D-Bus client that is given an address does not look for another one.
 */
export const ANTIGRAVITY_ACCOUNT_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null/rainver-no-session-bus",
};

// --- Reading a login ----------------------------------------------------------

/** Null when this daemon may not look. An empty token file is a write that was cut short, not a login. */
async function present(path: string, needsContent: boolean): Promise<boolean | null> {
  try {
    const info = await stat(path);
    return info.isFile() && (!needsContent || info.size > 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? false : null;
  }
}

export async function antigravityLoggedIn(home: string): Promise<boolean | null> {
  const unified = await present(join(home, DIRECTORY, UNIFIED_SESSION), false);
  return unified === null ? null : present(join(home, DIRECTORY, unified ? UNIFIED : TOKEN), true);
}

/** While this is so, `agy acp --login` refuses and points to `agy login`. */
export function antigravityUnifiedSession(home: string): boolean {
  return existsSync(join(home, DIRECTORY, UNIFIED_SESSION));
}

/** `agy login` and `agy logout` came with 1.5.28; an older release would take the word for a prompt. */
export function antigravityLogoutAvailable(runtimeKey: string, version: string | null): boolean {
  const parts = runtimeKey === ANTIGRAVITY_RUNTIME ? /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "") : null;
  if (!parts) return false;
  const [major, minor, patch] = parts.slice(1).map(Number) as [number, number, number];
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)));
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value ? value : null;
function jwtEmail(token: unknown): string | null {
  try {
    return typeof token === "string" ? text(record(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))).email) : null;
  } catch {
    return null;
  }
}

/** Whose token a file holds, and its grant. Both stay in this process. */
async function tokenOwner(path: string): Promise<{ email: string | null; grant: string | null }> {
  try {
    const login = record(JSON.parse(await readFile(path, "utf8"))), token = record(login.token);
    const email = text(login.id_token_email) ?? jwtEmail(login.id_token) ?? jwtEmail(token.id_token);
    return { email: email?.trim().toLowerCase() || null, grant: text(token.refresh_token) };
  } catch {
    return { email: null, grant: null };
  }
}

/**
 * The Google account a login directory belongs to, by email, the only identity
 * the CLI writes down. Null when a token does not say, and when the two
 * generations name different people: which one is used depends on the release.
 */
export async function antigravityEmail(home: string): Promise<string | null> {
  const emails = new Set<string | null>();
  for (const name of [TOKEN, UNIFIED]) {
    const path = join(home, DIRECTORY, name);
    if (await present(path, true) !== false) emails.add((await tokenOwner(path)).email);
  }
  return emails.size === 1 ? [...emails][0]! : null;
}

// --- Sharing it with a profile --------------------------------------------------

type Link = (source: string, target: string) => Promise<void>;

/** Puts a link where something may already be, without a moment in which nothing is there. */
async function placeLink(source: string, target: string, link: Link): Promise<void> {
  const staging = `${target}.${randomUUID()}.tmp`;
  try {
    await link(source, staging);
    await rename(staging, target);
  } finally {
    await rm(staging, { force: true });
  }
}

/**
 * Makes a profile's login files the same as those of the installation's login
 * home, so that whichever generation the CLI picks for a quota check it also
 * picks for the Run.
 *
 * The home decides. A refresh leaves a private copy in the profile; it goes
 * back only when it is newer and demonstrably the same account's. A profile
 * serves every copy of the CLI and outlives a change of account, so a newer
 * file alone proves nothing.
 */
export async function linkAntigravityLogin(profileRoot: string, loginHome: string, link: Link, log: (line: string) => void): Promise<void> {
  const from = join(loginHome, DIRECTORY), to = join(profileRoot, DIRECTORY);
  await mkdir(to, { recursive: true, mode: 0o700 });
  const flag = join(from, UNIFIED_SESSION), profileFlag = join(to, UNIFIED_SESSION);
  const unified = await present(flag, false);
  if (unified === null) throw new Error("This Host cannot read the Antigravity login of this installation");
  // The flag goes first and comes last: it must never point the CLI at a token that is not there.
  if (!unified) await rm(profileFlag, { force: true });
  for (const name of [TOKEN, UNIFIED]) await shareToken(join(from, name), join(to, name), link, (line) => log(`profile ${profileRoot}: ${line}`));
  if (unified && !await sameFile(flag, profileFlag)) await placeLink(flag, profileFlag, link);
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [first, second] = await Promise.all([a, b].map((path) => stat(path, { bigint: true }).catch(() => null)));
  return Boolean(first && second && first.ino === second.ino && first.dev === second.dev);
}

async function shareToken(source: string, target: string, link: Link, log: (line: string) => void): Promise<void> {
  const current = await lstat(target).catch(() => null);
  const available = await present(source, true);
  if (available === null) throw new Error("This Host cannot read the Antigravity login of this installation");
  if (!available) {
    // Signed out. A private copy would keep the account in use after that. Where
    // the CLI may hold the login in a keyring, a missing file says nothing.
    if (current && (current.isSymbolicLink() || antigravityUsesFiles())) {
      await rm(target, { force: true });
      log("removed a login its login home no longer has");
    }
    return;
  }
  if (current && await sameFile(source, target)) return;
  if (current?.isFile()) {
    const before = await stat(source);
    if (current.mtimeMs > before.mtimeMs && current.size > 0) {
      const [mine, home] = await Promise.all([tokenOwner(target), tokenOwner(source)]);
      const same = mine.email && home.email ? mine.email === home.email : mine.grant !== null && mine.grant === home.grant;
      const after = await stat(source).catch(() => null);
      if (same && after?.ino === before.ino && after.mtimeMs === before.mtimeMs) {
        try {
          await rename(target, source);
          log("handed its refreshed Antigravity login back to the login home");
        } catch (error) {
          // Another filesystem, or a home this daemon cannot write: the copy is current and the same account's.
          log(`keeps its own Antigravity login, newer than the login home's (${error instanceof Error ? error.message : String(error)})`);
          return;
        }
      } else log("dropped a private Antigravity login that is not known to be the installation's current one");
    }
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  await placeLink(source, target, link);
}
