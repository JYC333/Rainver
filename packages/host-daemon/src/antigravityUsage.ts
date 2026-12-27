import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { ACCOUNT_VERIFICATION_REQUIRED, isAccountVerificationUrl, type HostUsageQuota } from "@rainver/protocol";
import { ANTIGRAVITY_ACCOUNT_ENV, ANTIGRAVITY_RUNTIME, antigravityEmail, antigravityLoggedIn } from "./antigravityLogin.js";
import { clearStateRootEnv, helperProcessEnv } from "./providerBinding.js";
import { subscriptionAccountDisplay } from "./subscriptionIdentity.js";
import { killProcessGroup, settleProcessGroup } from "./processGroup.js";
import { terminalAuthAvailable, ptyArgv, terminalShellCommand } from "./terminalAuth.js";

// Native quota input: https://antigravity.google/docs/cli/statusline/
const record = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
const text = (v: unknown): string | null => typeof v === "string" && v.trim() ? v.trim() : null;
const empty = (error: string | null): HostUsageQuota => ({
  available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error,
});
function remaining(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1 ? (1 - v) * 100 : null;
}
function reset(v: unknown): string | null {
  const value = text(v);
  return value && Number.isFinite(Date.parse(value)) ? `Resets ${new Date(value).toISOString()}` : null;
}

const NATIVE_QUOTA_LABELS: ReadonlyMap<string, string> = new Map([
  ["3p-5h", "Claude / GPT · 5 hours"],
  ["3p-weekly", "Claude / GPT · Weekly"],
  ["gemini-5h", "Gemini · 5 hours"],
  ["gemini-weekly", "Gemini · Weekly"],
  ["gemini-argon-wtu-weekly", "Gemini 4 Argon · Weekly"],
]);

export function parseAntigravityQuota(value: unknown): HostUsageQuota {
  const root = record(value);
  const payload = record(root?.response) ?? record(root?.summary) ?? root;
  const windows: NonNullable<HostUsageQuota["windows"]> = [];
  if (Array.isArray(payload?.groups)) {
    for (const groupValue of payload.groups) {
      const group = record(groupValue);
      if (!Array.isArray(group?.buckets)) continue;
      for (const bucketValue of group.buckets) {
        const bucket = record(bucketValue);
        if (!bucket || bucket.disabled === true) continue;
        const id = text(bucket.bucketId) ?? text(bucket.id);
        if (!id || windows.some(w => w.id === id)) continue;
        const used = remaining(bucket.remainingFraction ?? record(bucket.remaining)?.remainingFraction);
        windows.push({
          id: id.slice(0, 256),
          scope: "family",
          label: NATIVE_QUOTA_LABELS.get(id) ?? `${text(group.displayName) ?? text(group.name) ?? "Quota"} · ${(text(bucket.displayName) ?? text(bucket.name) ?? id).replace(/\s+remaining$/i, "")}`.slice(0, 256),
          used_pct: used, resets: reset(bucket.resetTime),
        });
      }
    }
  }
  const result = empty(null);
  result.windows = windows.slice(0, 64);
  result.available = result.windows.some(w => w.used_pct !== null);
  // These are independent model/family allowances, not account-wide limits.
  // Keep them named; neither their maximum nor their sum is an overall meter.
  return result;
}

/**
 * What the CLI's own log says when Google answers every request of an account
 * with "verify your account": the reason, and the page where its owner does so.
 */
export function parseAntigravityVerification(log: string): HostUsageQuota | null {
  if (!/"reason":\s*"VALIDATION_REQUIRED"/.test(log)) return null;
  const written = [...log.matchAll(/"validation_url":\s*("(?:[^"\\\n]|\\.)*")/g)].at(-1)?.[1];
  let url: unknown = null;
  try { url = written ? JSON.parse(written) : null; } catch { /* the answer stands without its link */ }
  return {
    ...empty(ACCOUNT_VERIFICATION_REQUIRED),
    ...(typeof url === "string" && url.length <= 4096 && isAccountVerificationUrl(url) ? { verification_url: url } : {}),
  };
}

/** After that answer, how long a quota may still arrive and count for more. */
const VERIFICATION_GRACE_MS = 2_000;

/** Read the selected CLI's documented statusLine JSON without a prompt or model request. */
export async function probeAntigravity(
  home: string,
  seconds: number,
  executable = "agy",
  entryArgs: string[] = [],
  /** `home` is an added account's: the reading must be about the login in it, and nothing else may answer. */
  addedAccount = false,
): Promise<HostUsageQuota> {
  if (await antigravityLoggedIn(home) !== true) return empty("Log in to this Antigravity CLI copy before reading usage.");
  if (!terminalAuthAvailable()) return empty("Antigravity native quota inspection requires the script(1) terminal utility on this Host.");
  const scratch = await mkdtemp(join(tmpdir(), "rainver-antigravity-quota-"));
  const destination = join(scratch, "quota.json");
  const capture = join(scratch, "capture.mjs");
  await writeFile(capture, STATUSLINE_CAPTURE, { mode: 0o600, flag: "wx" });
  const settings = { statusLine: { type: "command", command: terminalShellCommand([process.execPath, capture, destination]) } };
  const nativeLog = join(scratch, "native.log");
  const pty = ptyArgv([executable, ...entryArgs, "--settings", JSON.stringify(settings), "--log-file", nativeLog]);
  const child = spawn(pty.command, pty.args, {
    cwd: scratch,
    env: {
      ...(addedAccount ? { ...clearStateRootEnv(process.env, ANTIGRAVITY_RUNTIME), ...ANTIGRAVITY_ACCOUNT_ENV } : helperProcessEnv(process.env, ANTIGRAVITY_RUNTIME)),
      HOME: home, TERM: "xterm-256color", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    },
    stdio: ["pipe", "ignore", "ignore"], detached: true,
  });
  let closed = false;
  let failed = false;
  const drained = new Promise<void>(resolve => {
    child.once("error", () => { failed = true; });
    child.once("close", () => { closed = true; resolve(); });
  });
  child.stdin?.on("error", () => {});
  let deadline = Date.now() + Math.max(1, seconds) * 1000;
  const verification = async () => parseAntigravityVerification(await readFile(nativeLog, "utf8").catch(() => ""));
  let nextLogCheck = Date.now() + 1000;
  let held = false;
  try {
    while (Date.now() < deadline) {
      try {
        const captured = JSON.parse(await readFile(destination, "utf8"));
        // Older captures were arrays; native identity and quota now share one sample.
        const buckets: unknown = Array.isArray(captured) ? captured : captured.buckets;
        const quota = parseAntigravityQuota({ groups: [{ displayName: "Antigravity", buckets }] });
        quota.account = Array.isArray(captured) ? null : captured.account ?? null;
        quota.account_display = Array.isArray(captured) ? null : subscriptionAccountDisplay(captured.account_display?.email);
        if (!quota.available) continue;
        if (addedAccount) {
          const email = await antigravityEmail(home);
          if (!email || quota.account?.account_id !== createHash("sha256").update(email).digest("hex")) {
            return { ...empty("Antigravity CLI did not confirm that this quota belongs to the selected account."), account: null };
          }
        }
        return quota;
      } catch { /* The native CLI has not published a measured quota yet. */ }
      if (closed) break;
      if (!held && Date.now() >= nextLogCheck) {
        nextLogCheck = Date.now() + 1000;
        // Such an account reports no quota, so little is left to wait for.
        if (await verification()) { held = true; deadline = Math.min(deadline, Date.now() + VERIFICATION_GRACE_MS); }
      }
      await delay(100);
    }
    const verify = await verification();
    if (verify) return verify;
    return empty(failed ? "Antigravity native quota inspection could not start." : "Antigravity CLI did not report measured quota before the check ended. Login status does not establish remaining capacity.");
  } finally {
    if (!closed) killProcessGroup(child, "SIGTERM");
    await Promise.race([drained, delay(3000)]);
    if (!closed) killProcessGroup(child, "SIGKILL");
    await drained;
    await settleProcessGroup(child, () => {}, { graceMs: 1000 });
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Only quota, scoped identity and the current-login email leave the native status line. */
const STATUSLINE_CAPTURE = String.raw`
import { writeFile, rename } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
let input = "";
for await (const chunk of process.stdin) {
  input += chunk;
  if (Buffer.byteLength(input) > 1024 * 1024) throw new Error("Native status line input exceeds its limit");
}
const payload = JSON.parse(input);
const email = typeof payload.email === "string" && payload.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email) ? payload.email.toLowerCase() : null;
const account = email ? { provider: "google", product: "antigravity", identity_kind: "email", account_id: createHash("sha256").update(email).digest("hex"), organization_id: null } : null;
const buckets = Object.entries(payload.quota ?? {}).filter(([id]) => /^[a-z0-9_.-]{1,128}$/i.test(id)).slice(0, 64).map(([id, value]) => ({
  bucketId: id, window: id,
  remainingFraction: typeof value?.remaining_fraction === "number" ? value.remaining_fraction : undefined,
  resetTime: typeof value?.reset_time === "string" && Number.isFinite(Date.parse(value.reset_time)) ? new Date(value.reset_time).toISOString() : undefined,
  disabled: value?.disabled === true,
}));
const destination = process.argv[2];
const temporary = destination + "." + randomUUID() + ".tmp";
await writeFile(temporary, JSON.stringify({ buckets, account, account_display: email ? { email } : null }), { mode: 0o600, flag: "wx" });
await rename(temporary, destination);
`;
